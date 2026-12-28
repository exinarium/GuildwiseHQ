import { z } from 'zod';
import { UserAvatarSchema } from '../avatars/index.ts';
import { IsoTime } from './common.ts';
import { ActiveOrgSchema, GuestOrgRefSchema, OrgRefSchema } from './orgs.ts';

export const LoginRequestSchema = z.object({ email: z.email(), password: z.string().min(1).max(256) });
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** The user's first-login tour: `new` (never shown), `in_progress` (resumable at `step`), `completed` or `dismissed` (skipped). */
export const TourStateSchema = z.object({
  status: z.enum(['new', 'in_progress', 'completed', 'dismissed']),
  step: z.number().int().min(0).default(0),
});
export type TourState = z.infer<typeof TourStateSchema>;
export const UpdateTourRequestSchema = z.object({
  status: z.enum(['in_progress', 'completed', 'dismissed']),
  step: z.number().int().min(0).max(100).default(0),
});
export type UpdateTourRequest = z.infer<typeof UpdateTourRequestSchema>;

export const WhatsNewSeenRequestSchema = z.object({
  entryIds: z
    .array(z.string().regex(/^[A-Za-z0-9._-]{1,200}$/))
    .min(1)
    .max(200),
});
export type WhatsNewSeenRequest = z.infer<typeof WhatsNewSeenRequestSchema>;
/** `PUT /api/auth/git-expert`: the user's own expert mode for version control (off by default). */
export const SetGitExpertRequestSchema = z.object({ enabled: z.boolean() });
export type SetGitExpertRequest = z.infer<typeof SetGitExpertRequestSchema>;

export const UserDtoSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  /** `super_admin` accounts belong to no organization and see the platform area only. */
  kind: z.enum(['user', 'super_admin']).default('user'),
  status: z.enum(['active', 'deactivated']),
  createdAt: IsoTime,
  lastLoginAt: IsoTime.nullable(),
  /** IANA zone (`Europe/Amsterdam`): browser-detected on first login, editable. Null until set. */
  timezone: z.string().nullable().optional(),
  /** The user's picture (null: initials). */
  avatar: UserAvatarSchema.nullable().optional(),
  twoFactorEnabled: z.boolean().default(false),
  /** Expert mode for version control (per user, off by default): branch names, completion pickers and "Mark merged" are shown. */
  gitExpert: z.boolean().optional(),
  /** Only on `me`. Kept per user on the server, so the tour does not come back on another device. */
  tour: TourStateSchema.optional(),
  /** Only on `me`. Ids of the "What's new" entries the user has seen (server-side, so it follows them across devices). */
  whatsNewSeen: z.array(z.string()).optional(),
  /** Only on `me`. The setup hub has opened by itself once (server-side, so it does not return on another device). */
  setupStartSeen: z.boolean().optional(),
});
export type UserDto = z.infer<typeof UserDtoSchema>;

/** Two-factor state of the account (owner decision 7). */
export const TwoFactorStateSchema = z.object({
  enabled: z.boolean(),
  /** The account must have it (super admin, or an organization the user belongs to requires it). */
  required: z.boolean(),
  /** Required but not set up yet: the session can only reach the setup endpoints until it is. */
  setupRequired: z.boolean(),
});
export type TwoFactorState = z.infer<typeof TwoFactorStateSchema>;

/** `GET /api/auth/me`; also the response of login and invitation accept. */
export const MeResponseSchema = z.object({
  user: UserDtoSchema,
  account: z.object({ kind: z.enum(['user', 'super_admin']) }).default({ kind: 'user' }),
  /** Deprecated alias for one release: the active org's role is owner or admin. */
  isAdmin: z.boolean(),
  /** Memberships (suspended ones are flagged by `status`). */
  orgs: z.array(OrgRefSchema).default([]),
  /** The organization of the request (`X-AOM-Org`, else the session's default). Null: platform account. */
  activeOrg: ActiveOrgSchema.nullable().default(null),
  /** Organizations where the user is a guest, with the projects they are on. */
  guestIn: z.array(GuestOrgRefSchema).default([]),
  guestProjectIds: z.array(z.uuid()).default([]),
  visibleProjectIds: z.array(z.uuid()),
  /** Org member invitations to this email plus pending project shares. */
  pendingInvitations: z.number().int().default(0),
  /** An Owner set a temporary password: the app shows only the "choose a new password" page until it is done. */
  mustChangePassword: z.boolean().default(false),
  twoFactor: TwoFactorStateSchema.default({ enabled: false, required: false, setupRequired: false }),
  /** Server feature flags the UI follows. `mockUi`: show the mock-runtime card fields (dev and e2e only). */
  /** `whatsNew`: the "What's new" popup is on (off together with the tour auto-start, AOM_TOUR_AUTOSTART=false, as in the e2e suite). */
  features: z.object({ mockUi: z.boolean(), whatsNew: z.boolean().optional() }).default({ mockUi: false }),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

/** `POST /api/auth/login`: a session, or (two-factor accounts) a challenge to answer with `/api/auth/login/2fa`. */
export const LoginChallengeResponseSchema = z.object({
  twoFactorRequired: z.literal(true),
  challenge: z.string().min(16),
  /** Recovery codes are accepted in place of the 6-digit code. */
  methods: z.array(z.enum(['totp', 'recovery'])),
});
export type LoginChallengeResponse = z.infer<typeof LoginChallengeResponseSchema>;
export const Login2faRequestSchema = z.object({
  challenge: z.string().min(16).max(200),
  /** A 6-digit code from the authenticator app, or a recovery code (`xxxxx-xxxxx`). */
  code: z.string().trim().min(6).max(32),
});
export type Login2faRequest = z.infer<typeof Login2faRequestSchema>;

/** `POST /api/auth/2fa/setup` (password re-entry): a fresh secret, not active until `enable` confirms a code. */
export const TwoFactorSetupRequestSchema = z.object({ password: z.string().min(1).max(256) });
export const TwoFactorSetupResponseSchema = z.object({
  secret: z.string(),
  otpauthUri: z.string(),
});
export type TwoFactorSetupResponse = z.infer<typeof TwoFactorSetupResponseSchema>;
export const TwoFactorEnableRequestSchema = z.object({ code: z.string().trim().length(6) });
/** The ten recovery codes are shown once. */
export const RecoveryCodesResponseSchema = z.object({ recoveryCodes: z.array(z.string()) });
export type RecoveryCodesResponse = z.infer<typeof RecoveryCodesResponseSchema>;
export const TwoFactorConfirmRequestSchema = z.object({
  password: z.string().min(1).max(256),
  code: z.string().trim().min(6).max(32),
});

export const PasswordSchema = z.string().min(12).max(256);

/** `POST /api/auth/password`: changes the signed-in user's password (other sessions are signed out). */
export const ChangePasswordRequestSchema = z.object({
  current: z.string().min(1).max(256),
  new: PasswordSchema,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

/** `POST /api/auth/password-reset/request` ("Forgot password?"): always answered the same way. */
export const PasswordResetRequestSchema = z.object({ email: z.email().max(320) });
export type PasswordResetRequest = z.infer<typeof PasswordResetRequestSchema>;
/** `POST /api/auth/password-reset/confirm`: the emailed token and the new password (the usual password rules). */
export const PasswordResetConfirmSchema = z.object({
  token: z.string().min(16).max(200),
  password: PasswordSchema,
  /**
   * 1.10.0 (R3): a 6-digit code from the authenticator app or a recovery code. Required when the account uses
   * two-factor login (400 `second_factor_required`); five wrong codes end the link.
   */
  code: z.string().trim().min(6).max(32).optional(),
});
export type PasswordResetConfirm = z.infer<typeof PasswordResetConfirmSchema>;
export const PasswordResetTokenParamsSchema = z.object({ token: z.string().min(16).max(200) });
/** `GET /api/auth/password-reset/:token`: whether the link still works and whether it needs a second factor (R3). */
export const PasswordResetLinkStateSchema = z.object({ valid: z.boolean(), secondFactor: z.boolean() });
export type PasswordResetLinkState = z.infer<typeof PasswordResetLinkStateSchema>;

// ---------------------------------------------------------------- platform Security page (R2, R4)

/** `GET /api/platform/security/failed-sign-ins`: newest first, from `login_failures` (kept 90 days). */
export const FailedSignInSchema = z.object({
  id: z.string(),
  at: IsoTime,
  email: z.string().nullable(),
  /** The account the address belongs to (null: unknown address). */
  userId: z.string().nullable(),
  displayName: z.string().nullable(),
  ip: z.string().nullable(),
  /** Browser family plus OS (never the full user agent). */
  uaFamily: z.string().nullable(),
  reason: z.string(),
});
export type FailedSignIn = z.infer<typeof FailedSignInSchema>;
export const FailedSignInsResponseSchema = z.object({
  items: z.array(FailedSignInSchema),
  /** Addresses and IPs locked right now. */
  locks: z.array(
    z.object({
      scope: z.enum(['account', 'ip']),
      key: z.string(),
      until: IsoTime,
      failures: z.number().int(),
    }),
  ),
});
export type FailedSignInsResponse = z.infer<typeof FailedSignInsResponseSchema>;

/** `GET /api/platform/security/sign-ins`: newest first, from `sign_ins` (`SessionStarted`). */
export const SignInRowSchema = z.object({
  seq: z.string(),
  at: IsoTime,
  userId: z.string(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  kind: z.string().nullable(),
  method: z.string(),
  ip: z.string().nullable(),
  uaFamily: z.string().nullable(),
  newDevice: z.boolean(),
});
export type SignInRow = z.infer<typeof SignInRowSchema>;
export const SignInsResponseSchema = z.object({ items: z.array(SignInRowSchema) });
export type SignInsResponse = z.infer<typeof SignInsResponseSchema>;
/** Query of both lists: an address or IP filter, and a page size. */
export const SecurityLogQuerySchema = z.object({
  q: z.string().trim().max(320).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type SecurityLogQuery = z.infer<typeof SecurityLogQuerySchema>;
/** `POST /api/platform/users/:id/send-password-reset`: who the link went to and until when it works. */
export const PasswordResetSentSchema = z.object({ sentTo: z.string(), expiresAt: IsoTime });
export type PasswordResetSent = z.infer<typeof PasswordResetSentSchema>;
