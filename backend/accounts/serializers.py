import secrets

from django.contrib.auth.models import Group, User
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from rest_framework import serializers

from .models import UserProfile

# No look-alike characters (0/O, 1/l/I), so a temporary password can be read out over the phone.
_TEMP_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'


def temporary_password(length=10):
    return ''.join(secrets.choice(_TEMP_ALPHABET) for _ in range(length))


class GroupSerializer(serializers.ModelSerializer):
    class Meta:
        model = Group
        fields = ['id', 'name']


class UserProfileSerializer(serializers.ModelSerializer):
    class Meta:
        model = UserProfile
        fields = ['phone', 'dr_code', 'warehouse', 'supervisor', 'sales_channel', 'is_blocked',
                  'must_change_password', 'reset_requested_at']
        read_only_fields = ['is_blocked', 'must_change_password', 'reset_requested_at']


def _product_permission():
    from django.contrib.auth.models import Permission
    return Permission.objects.filter(content_type__app_label='catalog', codename='manage_products').first()


def _has_product_permission(user):
    return user.user_permissions.filter(content_type__app_label='catalog', codename='manage_products').exists()


def _set_product_permission(user, allowed):
    perm = _product_permission()
    if perm:
        (user.user_permissions.add if allowed else user.user_permissions.remove)(perm)


class UserSerializer(serializers.ModelSerializer):
    """
    Administrator's user screen (requirement doc, Access Control #3: create, edit and
    block users, assign or change their role). ``is_admin`` = may manage users and has
    full access (Django staff + superuser).
    """
    profile = UserProfileSerializer(required=False)
    roles = serializers.SerializerMethodField()
    group_ids = serializers.PrimaryKeyRelatedField(
        source='groups', queryset=Group.objects.all(), many=True, required=False
    )
    is_admin = serializers.BooleanField(source='is_superuser', required=False)
    # Hamza, 28 Dec 2026: may add products and set their rates / commission (catalog.manage_products).
    can_manage_products = serializers.BooleanField(required=False, write_only=True)
    password = serializers.CharField(write_only=True, required=False, allow_blank=True)
    has_password = serializers.SerializerMethodField()

    class Meta:
        model = User
        fields = [
            'id', 'username', 'first_name', 'last_name', 'email', 'is_active', 'is_admin',
            'roles', 'group_ids', 'profile', 'last_login', 'date_joined', 'password', 'has_password',
            'can_manage_products',
        ]
        read_only_fields = ['is_active', 'last_login', 'date_joined']

    def get_roles(self, obj):
        return [g.name for g in obj.groups.all()]

    def get_has_password(self, obj):
        return obj.has_usable_password()

    def validate_username(self, value):
        value = value.strip().lower()
        qs = User.objects.filter(username__iexact=value)
        if self.instance:
            qs = qs.exclude(pk=self.instance.pk)
        if qs.exists():
            raise serializers.ValidationError('This username is already taken.')
        return value

    def validate(self, attrs):
        request = self.context.get('request')
        if self.instance and request and self.instance.pk == request.user.pk and attrs.get('is_superuser') is False:
            raise serializers.ValidationError({'is_admin': 'You cannot remove your own administrator access.'})
        password = attrs.get('password')
        if password:
            try:
                validate_password(password, User(username=attrs.get('username', ''),
                                                 first_name=attrs.get('first_name', '')))
            except DjangoValidationError as exc:
                raise serializers.ValidationError({'password': exc.messages})
        return attrs

    @transaction.atomic
    def create(self, validated_data):
        profile_data = validated_data.pop('profile', {})
        groups = validated_data.pop('groups', [])
        password = validated_data.pop('password', '') or temporary_password()
        is_admin = validated_data.pop('is_superuser', False)
        products = validated_data.pop('can_manage_products', False)
        user = User(**validated_data, is_superuser=is_admin, is_staff=is_admin)
        user.set_password(password)
        user.save()
        user.groups.set(groups)
        _set_product_permission(user, products)
        user.profile, _ = UserProfile.objects.update_or_create(
            user=user, defaults={**profile_data, 'must_change_password': True})
        user.temporary_password = password
        return user

    @transaction.atomic
    def update(self, instance, validated_data):
        profile_data = validated_data.pop('profile', None)
        groups = validated_data.pop('groups', None)
        validated_data.pop('password', None)   # passwords change only through reset_password
        products = validated_data.pop('can_manage_products', None)
        if products is not None:
            _set_product_permission(instance, products)
        if 'is_superuser' in validated_data:
            instance.is_staff = validated_data['is_superuser']
        for attr, value in validated_data.items():
            setattr(instance, attr, value)
        instance.save()
        if groups is not None:
            instance.groups.set(groups)
        if profile_data:
            instance.profile, _ = UserProfile.objects.update_or_create(user=instance, defaults=profile_data)
        return instance

    def to_representation(self, instance):
        data = super().to_representation(instance)
        data['can_manage_products'] = _has_product_permission(instance)
        if getattr(instance, 'temporary_password', None):
            data['temporary_password'] = instance.temporary_password
        return data


class MeSerializer(serializers.ModelSerializer):
    profile = UserProfileSerializer()
    roles = serializers.SerializerMethodField()

    class Meta:
        model = User
        fields = [
            'id', 'username', 'first_name', 'last_name', 'email',
            'is_superuser', 'is_staff', 'roles', 'profile', 'can_manage_products', 'can_view_targets',
            'can_upload_expenses',
        ]

    can_manage_products = serializers.SerializerMethodField()
    can_view_targets = serializers.SerializerMethodField()
    can_upload_expenses = serializers.SerializerMethodField()

    def get_can_view_targets(self, obj):
        return obj.is_superuser or obj.has_perm('distribution.view_salestarget')

    def get_can_upload_expenses(self, obj):
        return obj.is_superuser or obj.has_perm('accounting.add_voucher')

    def get_roles(self, obj):
        return list(obj.groups.values_list('name', flat=True))

    def get_can_manage_products(self, obj):
        return obj.is_superuser or _has_product_permission(obj)


class ChangePasswordSerializer(serializers.Serializer):
    current_password = serializers.CharField()
    new_password = serializers.CharField()

    def validate_current_password(self, value):
        if not self.context['request'].user.check_password(value):
            raise serializers.ValidationError('Current password is wrong.')
        return value

    def validate(self, attrs):
        if attrs['new_password'] == attrs['current_password']:
            raise serializers.ValidationError({'new_password': 'Choose a password different from the current one.'})
        try:
            validate_password(attrs['new_password'], self.context['request'].user)
        except DjangoValidationError as exc:
            raise serializers.ValidationError({'new_password': exc.messages})
        return attrs
