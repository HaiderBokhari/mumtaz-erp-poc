"""
JWT checks on top of simplejwt (access control, user management request):
a token issued before the user's ``tokens_valid_after`` (password changed or
reset, user blocked) is refused, so "sign out everywhere" works without a
token blacklist table.
"""
from django.contrib.auth.models import User
from rest_framework.exceptions import AuthenticationFailed, PermissionDenied
from rest_framework_simplejwt.authentication import JWTAuthentication
from rest_framework_simplejwt.exceptions import InvalidToken
from rest_framework_simplejwt.serializers import TokenRefreshSerializer
from rest_framework_simplejwt.tokens import RefreshToken


def token_still_valid(user, token):
    profile = getattr(user, 'profile', None)
    if profile is None:
        return True
    if profile.is_blocked:
        return False
    after = profile.tokens_valid_after
    return after is None or int(token.get('iat', 0)) >= int(after.timestamp())


class SessionCheckedJWTAuthentication(JWTAuthentication):
    def authenticate(self, request):
        result = super().authenticate(request)
        if result is not None:
            from .ptc_view import allowed, is_ptc_view
            if is_ptc_view(result[0]) and not allowed(request):
                raise PermissionDenied('Not available in the PTC view.')
        return result

    def get_user(self, validated_token):
        user = super().get_user(validated_token)
        if not token_still_valid(user, validated_token):
            raise AuthenticationFailed('Signed out: please log in again.', code='session_ended')
        return user


class SessionCheckedRefreshSerializer(TokenRefreshSerializer):
    def validate(self, attrs):
        refresh = RefreshToken(attrs['refresh'])
        user = User.objects.select_related('profile').filter(pk=refresh.get('user_id')).first()
        if user is None or not user.is_active or not token_still_valid(user, refresh):
            raise InvalidToken('Signed out: please log in again.')
        return super().validate(attrs)
