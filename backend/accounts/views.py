from django.contrib.auth.models import Group, User
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.utils import timezone
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import AllowAny, IsAdminUser, IsAuthenticated
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework_simplejwt.views import TokenObtainPairView

from .models import UserProfile
from .serializers import ChangePasswordSerializer, GroupSerializer, MeSerializer, UserSerializer, temporary_password


def _tokens(user):
    refresh = RefreshToken.for_user(user)
    return {'access': str(refresh.access_token), 'refresh': str(refresh)}


def _profile(user):
    try:
        return user.profile
    except UserProfile.DoesNotExist:
        user.profile = UserProfile.objects.create(user=user)
        return user.profile


class MeView(viewsets.ViewSet):
    permission_classes = [IsAuthenticated]

    def list(self, request):
        return Response(MeSerializer(request.user).data)

    @action(detail=False, methods=['post'], url_path='change-password')
    def change_password(self, request):
        """
        Any user changes their own password (needs the current one). Every other
        login of theirs is signed out; this session gets fresh tokens.
        """
        serializer = ChangePasswordSerializer(data=request.data, context={'request': request})
        serializer.is_valid(raise_exception=True)
        user = request.user
        user.set_password(serializer.validated_data['new_password'])
        user.save(update_fields=['password'])
        profile = _profile(user)
        profile.must_change_password = False
        profile.reset_requested_at = None
        profile.sign_out_everywhere()
        profile.save(update_fields=['must_change_password', 'reset_requested_at', 'tokens_valid_after'])
        return Response({'detail': 'Password changed.', **_tokens(user)})

    @action(detail=False, methods=['post'], url_path='sign-out-everywhere')
    def sign_out_everywhere(self, request):
        """Sign out every device (e.g. a lost phone); this session gets fresh tokens."""
        profile = _profile(request.user)
        profile.sign_out_everywhere()
        profile.save(update_fields=['tokens_valid_after'])
        return Response({'detail': 'Signed out of all other devices.', **_tokens(request.user)})


class UserViewSet(viewsets.ModelViewSet):
    """
    Admin-only: create/edit/block users, assign roles, reset passwords.
    Requirement doc, Access Control #3: "Administrator will be able to
    create, edit, and block users, assign or change their role."
    """
    queryset = (User.objects.select_related('profile').prefetch_related('groups')
                .order_by('-is_superuser', 'first_name', 'username'))
    serializer_class = UserSerializer
    permission_classes = [IsAdminUser]
    pagination_class = None
    filterset_fields = ['is_active', 'groups']
    search_fields = ['username', 'first_name', 'last_name', 'email', 'profile__dr_code']
    http_method_names = ['get', 'post', 'patch', 'head', 'options']   # no delete: block instead (keeps history)

    def _guard_self(self, user, what):
        if user.pk == self.request.user.pk:
            return Response({'detail': f'You cannot {what} your own account.'}, status=status.HTTP_400_BAD_REQUEST)
        return None

    @action(detail=True, methods=['post'])
    def block(self, request, pk=None):
        user = self.get_object()
        if (refusal := self._guard_self(user, 'block')):
            return refusal
        profile = _profile(user)
        profile.is_blocked = True
        profile.sign_out_everywhere()
        profile.save()
        user.is_active = False
        user.save(update_fields=['is_active'])
        return Response(UserSerializer(user).data)

    @action(detail=True, methods=['post'])
    def unblock(self, request, pk=None):
        user = self.get_object()
        profile = _profile(user)
        profile.is_blocked = False
        profile.save()
        user.is_active = True
        user.save(update_fields=['is_active'])
        return Response(UserSerializer(user).data)

    @action(detail=True, methods=['post'], url_path='reset-password')
    @transaction.atomic
    def reset_password(self, request, pk=None):
        """
        Give the user a temporary password (typed by the administrator or generated),
        sign them out everywhere, and make them choose their own at the next login.
        The temporary password is returned once, to pass on to the user.
        """
        user = self.get_object()
        password = (request.data.get('password') or '').strip() or temporary_password()
        try:
            validate_password(password, user)
        except DjangoValidationError as exc:
            return Response({'password': exc.messages}, status=status.HTTP_400_BAD_REQUEST)
        user.set_password(password)
        user.save(update_fields=['password'])
        profile = _profile(user)
        profile.must_change_password = True
        profile.reset_requested_at = None
        profile.sign_out_everywhere()
        profile.save(update_fields=['must_change_password', 'reset_requested_at', 'tokens_valid_after'])
        return Response({'temporary_password': password, 'user': UserSerializer(user).data})

    @action(detail=True, methods=['post'], url_path='dismiss-reset-request')
    def dismiss_reset_request(self, request, pk=None):
        profile = _profile(self.get_object())
        profile.reset_requested_at = None
        profile.save(update_fields=['reset_requested_at'])
        return Response(UserSerializer(profile.user).data)


class GroupViewSet(viewsets.ReadOnlyModelViewSet):
    """Read-only list of the fixed roles, for populating role pickers in the UI."""
    queryset = Group.objects.all().order_by('name')
    serializer_class = GroupSerializer
    permission_classes = [IsAuthenticated]
    pagination_class = None


class ThrottledTokenObtainPairView(TokenObtainPairView):
    """Login, limited per IP so passwords cannot be guessed at speed."""
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = 'login'


class PasswordResetRequestView(APIView):
    """
    "Forgot password?" on the login page. There is no email / SMS service, so this
    flags the account for the administrators, who reset it from the Users screen
    and pass on a temporary password. The answer is the same whether or not the
    username exists, so it can't be used to find usernames.
    """
    permission_classes = [AllowAny]
    authentication_classes = []
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = 'password_reset'

    def post(self, request):
        username = (request.data.get('username') or '').strip()
        user = User.objects.filter(username__iexact=username, is_active=True).first() if username else None
        if user is not None:
            profile = _profile(user)
            profile.reset_requested_at = timezone.now()
            profile.save(update_fields=['reset_requested_at'])
        return Response({'detail': 'Your request has been sent to the administrator, who will give you a '
                                   'temporary password.'})
