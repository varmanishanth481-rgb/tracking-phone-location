/**
 * Role-Based Access Control (RBAC) policy matrix and tenant authorization guards.
 *
 * Crucial privacy invariant:
 *   Personal Individual Vault data (/api/vault/*) is NEVER accessible to another user
 *   regardless of tenant role (even tenant_admin or auditor). Only the vault owner
 *   with an MFA-verified session may unlock their own individual vault.
 */

export const TENANT_ROLES = [
  'tenant_admin',
  'recovery_operator',
  'device_owner',
  'auditor',
  'viewer'
];

export const TENANT_ROLE_SET = new Set(TENANT_ROLES);

const ROLE_PERMISSIONS = {
  tenant_admin: new Set([
    'tenant:manage',
    'members:manage',
    'devices:read',
    'devices:write',
    'devices:command',
    'devices:erase',
    'shares:manage',
    'reports:read',
    'reports:triage',
    'audit:read',
    'metrics:read',
    'vault:rekey'
  ]),
  recovery_operator: new Set([
    'devices:read',
    'devices:write',
    'devices:command',
    'shares:manage',
    'reports:read',
    'reports:triage',
    'audit:read',
    'metrics:read'
  ]),
  device_owner: new Set([
    'devices:read_own',
    'devices:write_own',
    'devices:command_own',
    'devices:erase_own',
    'shares:manage_own',
    'reports:read_own',
    'reports:triage_own',
    'audit:read_own',
    'metrics:read'
  ]),
  auditor: new Set([
    'devices:read',
    'reports:read',
    'audit:read',
    'metrics:read'
  ]),
  viewer: new Set([
    'devices:read',
    'reports:read'
  ])
};

const ACTION_PERMISSION_MAP = {
  read: { any: 'devices:read', own: 'devices:read_own' },
  write: { any: 'devices:write', own: 'devices:write_own' },
  command: { any: 'devices:command', own: 'devices:command_own' },
  erase: { any: 'devices:erase', own: 'devices:erase_own' },
  shares: { any: 'shares:manage', own: 'shares:manage_own' },
  reports: { any: 'reports:read', own: 'reports:read_own' },
  triage: { any: 'reports:triage', own: 'reports:triage_own' },
  audit: { any: 'audit:read', own: 'audit:read_own' }
};

export function normalizeTenantRole(rawRole, fallback = 'device_owner') {
  const clean = String(rawRole || '').trim().toLowerCase();
  if (clean === 'owner' || clean === 'admin') return 'tenant_admin';
  if (TENANT_ROLE_SET.has(clean)) return clean;
  return fallback;
}

export function getRolePermissions(role) {
  const normalized = normalizeTenantRole(role, 'viewer');
  return Array.from(ROLE_PERMISSIONS[normalized] || []);
}

export function hasPermission(role, permission) {
  const normalized = normalizeTenantRole(role, 'viewer');
  const set = ROLE_PERMISSIONS[normalized];
  return Boolean(set && set.has(permission));
}

export function canAccessDevice({ role, userId }, deviceRow, action = 'read') {
  if (!deviceRow) return false;
  const mapping = ACTION_PERMISSION_MAP[action];
  if (!mapping) return false;
  if (hasPermission(role, mapping.any)) {
    return true;
  }
  if (hasPermission(role, mapping.own) && userId && deviceRow.uid === userId) {
    return true;
  }
  return false;
}

export function canListAllTenantDevices(role) {
  return hasPermission(role, 'devices:read');
}
