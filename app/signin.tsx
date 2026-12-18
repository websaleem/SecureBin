import { useRouter } from 'expo-router';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AuthError,
  confirmForgotPassword,
  confirmSignUp,
  forgotPassword,
  resendCode,
  signIn,
  signUp,
} from '../services/auth';

type Mode = 'signIn' | 'signUp' | 'confirm' | 'forgot' | 'reset';

const TITLES: Record<Mode, string> = {
  signIn: 'Sign in to SecureBin',
  signUp: 'Create your account',
  confirm: 'Check your email',
  forgot: 'Reset your password',
  reset: 'Choose a new password',
};

const SUBTITLES: Record<Mode, string> = {
  signIn: 'An account keeps SecureBin free for everyone by stopping automated misuse.',
  signUp: 'We only use your email to sign you in and to send verification codes.',
  confirm: 'We sent a 6-digit code to your email. Enter it below to finish creating your account.',
  forgot: "Enter your account's email and we'll send you a code.",
  reset: 'Enter the code we emailed you and a new password.',
};

const BUTTONS: Record<Mode, string> = {
  signIn: 'Sign In',
  signUp: 'Create Account',
  confirm: 'Confirm',
  forgot: 'Send Code',
  reset: 'Set Password',
};

export default function SignInScreen() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('signIn');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  function go(next: Mode) {
    setMode(next);
    setError('');
    setNotice('');
    setCode('');
    if (next !== 'signIn' && next !== 'confirm') setPassword('');
  }

  const needsEmail = mode !== 'confirm' && mode !== 'reset';
  const needsPassword = mode === 'signIn' || mode === 'signUp' || mode === 'reset';
  const needsCode = mode === 'confirm' || mode === 'reset';
  const canSubmit =
    !busy &&
    (!needsEmail || /\S+@\S+\.\S+/.test(email.trim())) &&
    (!needsPassword || password.length >= (mode === 'signIn' ? 1 : 8)) &&
    (!needsCode || code.trim().length >= 6);

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      switch (mode) {
        case 'signIn':
          await signIn(email, password);
          router.replace('/');
          return;
        case 'signUp':
          await signUp(email, password);
          go('confirm');
          return;
        case 'confirm':
          await confirmSignUp(email, code);
          // The password is still in state from the sign-up form, so finish
          // signing in rather than making the user type it again.
          if (password) {
            await signIn(email, password);
            router.replace('/');
          } else {
            go('signIn');
            setNotice('Email confirmed. Please sign in.');
          }
          return;
        case 'forgot':
          await forgotPassword(email);
          go('reset');
          return;
        case 'reset':
          await confirmForgotPassword(email, code, password);
          go('signIn');
          setNotice('Password changed. Please sign in.');
          return;
      }
    } catch (err) {
      if (err instanceof AuthError && err.code === 'UserNotConfirmedException') {
        // Signed up earlier but never entered the code: send a fresh one and
        // pick up where they left off. Keep the password for the auto sign-in.
        await resendCode(email).catch(() => undefined);
        setMode('confirm');
        setCode('');
        setNotice('Your email is not confirmed yet. We sent you a new code.');
        return;
      }
      setError(err instanceof AuthError ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function handleResend() {
    setError('');
    try {
      await resendCode(email);
      setNotice('A new code is on its way.');
    } catch (err) {
      setError(err instanceof AuthError ? err.message : 'Could not send a new code.');
    }
  }

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>{TITLES[mode]}</Text>
        <Text style={styles.subtitle}>
          {SUBTITLES[mode]}
          {(mode === 'confirm' || mode === 'reset') && email ? `\n${email.trim()}` : ''}
        </Text>

        {needsEmail && (
          <>
            <Text style={styles.label}>Email</Text>
            <TextInput
              style={styles.input}
              value={email}
              onChangeText={setEmail}
              placeholder="you@example.com"
              placeholderTextColor="rgba(255,255,255,0.3)"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              keyboardType="email-address"
              textContentType="username"
              editable={!busy}
            />
          </>
        )}

        {needsCode && (
          <>
            <Text style={styles.label}>Code</Text>
            <TextInput
              style={styles.input}
              value={code}
              onChangeText={t => setCode(t.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456"
              placeholderTextColor="rgba(255,255,255,0.3)"
              keyboardType="number-pad"
              autoComplete="one-time-code"
              textContentType="oneTimeCode"
              editable={!busy}
            />
          </>
        )}

        {needsPassword && (
          <>
            <Text style={styles.label}>{mode === 'reset' ? 'New password' : 'Password'}</Text>
            <TextInput
              style={styles.input}
              value={password}
              onChangeText={setPassword}
              placeholder={mode === 'signIn' ? '' : 'At least 8 characters'}
              placeholderTextColor="rgba(255,255,255,0.3)"
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete={mode === 'signIn' ? 'current-password' : 'new-password'}
              textContentType={mode === 'signIn' ? 'password' : 'newPassword'}
              editable={!busy}
              onSubmitEditing={submit}
            />
          </>
        )}

        {!!error && <Text style={styles.error}>{error}</Text>}
        {!!notice && <Text style={styles.notice}>{notice}</Text>}

        <TouchableOpacity
          style={[styles.primaryBtn, !canSubmit && styles.primaryBtnDisabled]}
          onPress={submit}
          disabled={!canSubmit}
          activeOpacity={0.85}
        >
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryBtnText}>{BUTTONS[mode]}</Text>}
        </TouchableOpacity>

        <View style={styles.links}>
          {mode === 'signIn' && (
            <>
              <Link text="New here? Create an account" onPress={() => go('signUp')} />
              <Link text="Forgot your password?" onPress={() => go('forgot')} />
            </>
          )}
          {mode === 'signUp' && <Link text="Already have an account? Sign in" onPress={() => go('signIn')} />}
          {mode === 'confirm' && (
            <>
              <Link text="Send a new code" onPress={handleResend} />
              <Link text="Back to sign in" onPress={() => go('signIn')} />
            </>
          )}
          {(mode === 'forgot' || mode === 'reset') && <Link text="Back to sign in" onPress={() => go('signIn')} />}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Link({ text, onPress }: { text: string; onPress: () => void }) {
  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.7} style={styles.linkBtn}>
      <Text style={styles.linkText}>{text}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#1a1a1a' },
  container: {
    flexGrow: 1,
    padding: 32,
    paddingTop: 96,
  },
  title: {
    fontSize: 28,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 12,
  },
  subtitle: {
    fontSize: 15,
    color: 'rgba(255,255,255,0.7)',
    marginBottom: 32,
    lineHeight: 22,
  },
  label: {
    fontSize: 13,
    fontWeight: '700',
    color: 'rgba(255,255,255,0.5)',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginBottom: 8,
  },
  input: {
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.2)',
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
    color: '#fff',
    fontSize: 16,
    marginBottom: 20,
  },
  error: {
    color: '#ff8a80',
    fontSize: 14,
    marginBottom: 16,
    lineHeight: 20,
  },
  notice: {
    color: '#a5d6a7',
    fontSize: 14,
    marginBottom: 16,
    lineHeight: 20,
  },
  primaryBtn: {
    backgroundColor: '#4CAF50',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 4,
  },
  primaryBtnDisabled: {
    backgroundColor: 'rgba(76,175,80,0.35)',
  },
  primaryBtnText: {
    color: '#fff',
    fontSize: 17,
    fontWeight: '700',
  },
  links: {
    marginTop: 24,
    alignItems: 'center',
    gap: 4,
  },
  linkBtn: {
    paddingVertical: 8,
  },
  linkText: {
    color: 'rgba(255,255,255,0.7)',
    fontSize: 15,
  },
});
