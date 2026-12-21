import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

/**
 * Email and password sign-in against Cognito.
 *
 * The app calls Cognito's public JSON API directly instead of pulling in
 * Amplify or amazon-cognito-identity-js: every call it needs (sign up,
 * confirm, sign in, refresh, reset, sign out, delete) is an unauthenticated
 * POST that takes the public client id, so a dependency would add size and
 * nothing else. The password goes to Cognito over TLS and is never stored.
 *
 * Tokens live in the platform keystore (expo-secure-store), never in
 * AsyncStorage. Only the access token is ever sent to SecureBin's own API.
 */

const REGION = process.env.EXPO_PUBLIC_COGNITO_REGION || 'ap-southeast-2';
const CLIENT_ID = process.env.EXPO_PUBLIC_COGNITO_CLIENT_ID ?? '';
const ENDPOINT = `https://cognito-idp.${REGION}.amazonaws.com/`;

const KEY_ACCESS = 'sb_auth_access';
const KEY_ACCESS_EXP = 'sb_auth_access_exp';
const KEY_REFRESH = 'sb_auth_refresh';
const KEY_EMAIL = 'sb_auth_email';
// Lives in AsyncStorage, which is wiped on uninstall. See loadSession.
const KEY_INSTALL_MARK = 'sb_auth_install_mark';

// Refresh a little before expiry so a token cannot lapse between being read
// here and being checked by the backend.
const EXPIRY_MARGIN_MS = 2 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;

export class AuthError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    Object.setPrototypeOf(this, AuthError.prototype);
  }
}

/** Cognito error types mapped to wording a person can act on. */
const FRIENDLY: Record<string, string> = {
  NotAuthorizedException: 'Incorrect email or password.',
  UserNotFoundException: 'Incorrect email or password.',
  UsernameExistsException: 'An account with this email already exists. Try signing in.',
  UserNotConfirmedException: 'Please confirm your email address first.',
  CodeMismatchException: 'That code is not right. Check the email and try again.',
  ExpiredCodeException: 'That code has expired. Request a new one.',
  InvalidPasswordException: 'Password must be at least 8 characters.',
  InvalidParameterException: 'Please check the email address and password.',
  LimitExceededException: 'Too many attempts. Please wait a while and try again.',
  TooManyRequestsException: 'Too many attempts. Please wait a while and try again.',
  TooManyFailedAttemptsException: 'Too many attempts. Please wait a while and try again.',
  CodeDeliveryFailureException: 'We could not send the email. Please try again later.',
};

async function cognito<T = any>(op: string, body: Record<string, unknown>): Promise<T> {
  if (!CLIENT_ID) {
    throw new AuthError('CONFIG', 'Sign-in is not configured in this build.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': `AWSCognitoIdentityProviderService.${op}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    throw new AuthError('NETWORK', 'Could not connect. Check your connection and try again.');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // fall through with an empty body
  }
  if (!res.ok) {
    // __type looks like "NotAuthorizedException" or
    // "com.amazonaws...#NotAuthorizedException".
    const type = String(data.__type ?? '').split('#').pop() || 'Unknown';
    const message =
      type === 'InvalidPasswordException' && typeof data.message === 'string'
        ? data.message.replace(/^Password did not conform with policy: /, '')
        : FRIENDLY[type] ?? 'Something went wrong. Please try again.';
    throw new AuthError(type, message);
  }
  return data as T;
}

// ── Session storage ─────────────────────────────────────────────────────────

type Session = { accessToken: string; expiresAt: number; refreshToken: string; email: string };

let cached: Session | null | undefined;
const listeners = new Set<(signedIn: boolean) => void>();

function notify() {
  const signedIn = !!cached;
  listeners.forEach(fn => fn(signedIn));
}

/** Be told when the user signs in or out. Returns an unsubscribe function. */
export function onAuthChange(fn: (signedIn: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function loadSession(): Promise<Session | null> {
  if (cached !== undefined) return cached;
  // The iOS keychain survives uninstalling the app, so a reinstall would come
  // back signed in to whatever account was last used, which may not be the
  // current owner's. AsyncStorage does not survive, so a missing mark means
  // this is a fresh install and anything in the keystore is left over.
  // On Android the keystore entries go with the app and this is a no-op.
  if (!(await AsyncStorage.getItem(KEY_INSTALL_MARK))) {
    await Promise.all(
      [KEY_ACCESS, KEY_ACCESS_EXP, KEY_REFRESH, KEY_EMAIL].map(k =>
        SecureStore.deleteItemAsync(k).catch(() => undefined),
      ),
    );
    await AsyncStorage.setItem(KEY_INSTALL_MARK, '1');
  }
  const [accessToken, exp, refreshToken, email] = await Promise.all([
    SecureStore.getItemAsync(KEY_ACCESS),
    SecureStore.getItemAsync(KEY_ACCESS_EXP),
    SecureStore.getItemAsync(KEY_REFRESH),
    SecureStore.getItemAsync(KEY_EMAIL),
  ]);
  cached = refreshToken
    ? { accessToken: accessToken ?? '', expiresAt: Number(exp) || 0, refreshToken, email: email ?? '' }
    : null;
  return cached;
}

async function saveSession(s: Session) {
  // Stored as separate entries: iOS keychain values over ~2 KB can be
  // refused, and a Cognito refresh token alone is close to that.
  await Promise.all([
    SecureStore.setItemAsync(KEY_ACCESS, s.accessToken),
    SecureStore.setItemAsync(KEY_ACCESS_EXP, String(s.expiresAt)),
    SecureStore.setItemAsync(KEY_REFRESH, s.refreshToken),
    SecureStore.setItemAsync(KEY_EMAIL, s.email),
  ]);
  cached = s;
  notify();
}

async function clearSession() {
  await Promise.all(
    [KEY_ACCESS, KEY_ACCESS_EXP, KEY_REFRESH, KEY_EMAIL].map(k =>
      SecureStore.deleteItemAsync(k).catch(() => undefined),
    ),
  );
  cached = null;
  notify();
}

function normaliseEmail(email: string) {
  return email.trim().toLowerCase();
}

// ── Public API ──────────────────────────────────────────────────────────────

export async function isSignedIn(): Promise<boolean> {
  return !!(await loadSession());
}

export async function getSignedInEmail(): Promise<string | null> {
  return (await loadSession())?.email || null;
}

export async function signUp(email: string, password: string): Promise<void> {
  const e = normaliseEmail(email);
  await cognito('SignUp', {
    ClientId: CLIENT_ID,
    Username: e,
    Password: password,
    UserAttributes: [{ Name: 'email', Value: e }],
  });
}

export async function confirmSignUp(email: string, code: string): Promise<void> {
  await cognito('ConfirmSignUp', {
    ClientId: CLIENT_ID,
    Username: normaliseEmail(email),
    ConfirmationCode: code.trim(),
  });
}

export async function resendCode(email: string): Promise<void> {
  await cognito('ResendConfirmationCode', { ClientId: CLIENT_ID, Username: normaliseEmail(email) });
}

export async function signIn(email: string, password: string): Promise<void> {
  const e = normaliseEmail(email);
  const data = await cognito('InitiateAuth', {
    ClientId: CLIENT_ID,
    AuthFlow: 'USER_PASSWORD_AUTH',
    AuthParameters: { USERNAME: e, PASSWORD: password },
  });
  const r = data.AuthenticationResult;
  if (!r?.AccessToken || !r?.RefreshToken) {
    // A challenge (e.g. NEW_PASSWORD_REQUIRED for an admin-created user) is
    // not something this app's sign-up path can produce.
    throw new AuthError('CHALLENGE', 'This account needs attention. Please reset your password.');
  }
  await saveSession({
    accessToken: r.AccessToken,
    expiresAt: Date.now() + (Number(r.ExpiresIn) || 3600) * 1000,
    refreshToken: r.RefreshToken,
    email: e,
  });
}

export async function forgotPassword(email: string): Promise<void> {
  await cognito('ForgotPassword', { ClientId: CLIENT_ID, Username: normaliseEmail(email) });
}

export async function confirmForgotPassword(email: string, code: string, newPassword: string): Promise<void> {
  await cognito('ConfirmForgotPassword', {
    ClientId: CLIENT_ID,
    Username: normaliseEmail(email),
    ConfirmationCode: code.trim(),
    Password: newPassword,
  });
}

let refreshing: Promise<string | null> | null = null;

async function refresh(session: Session): Promise<string | null> {
  try {
    const data = await cognito('InitiateAuth', {
      ClientId: CLIENT_ID,
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: { REFRESH_TOKEN: session.refreshToken },
    });
    const r = data.AuthenticationResult;
    if (!r?.AccessToken) throw new AuthError('Unknown', 'refresh returned no token');
    await saveSession({
      ...session,
      accessToken: r.AccessToken,
      expiresAt: Date.now() + (Number(r.ExpiresIn) || 3600) * 1000,
      // Cognito returns a new refresh token only when rotation is enabled.
      refreshToken: r.RefreshToken ?? session.refreshToken,
    });
    return r.AccessToken;
  } catch (err) {
    // A rejected refresh token (expired, revoked, account deleted) means the
    // user must sign in again. A network failure does not: keep the session
    // and let the caller report the connection problem.
    if (err instanceof AuthError && err.code === 'NotAuthorizedException') {
      await clearSession();
      return null;
    }
    throw err;
  }
}

/**
 * A valid access token, refreshing it if it is near expiry, or null if the
 * user is not signed in. `force` refreshes even an apparently valid token,
 * for when the backend has just refused it.
 */
export async function getAccessToken(force = false): Promise<string | null> {
  const session = await loadSession();
  if (!session) return null;
  if (!force && session.accessToken && session.expiresAt - EXPIRY_MARGIN_MS > Date.now()) {
    return session.accessToken;
  }
  // Concurrent callers share one refresh rather than racing several.
  if (!refreshing) {
    refreshing = refresh(session).finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

/** Sign out on this device and revoke the refresh token. */
export async function signOut(): Promise<void> {
  const session = await loadSession();
  if (session) {
    // Best effort: signing out locally must work offline too.
    await cognito('RevokeToken', { ClientId: CLIENT_ID, Token: session.refreshToken }).catch(() => undefined);
  }
  await clearSession();
}

/** Permanently delete the Cognito account, then sign out locally. */
export async function deleteAccount(): Promise<void> {
  const token = await getAccessToken();
  if (!token) throw new AuthError('NotAuthorizedException', 'Please sign in again to delete your account.');
  await cognito('DeleteUser', { AccessToken: token });
  await clearSession();
}
