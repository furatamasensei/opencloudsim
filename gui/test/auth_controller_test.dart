import 'package:flutter_test/flutter_test.dart';
import 'package:opencloudsim_node/auth_api.dart';
import 'package:opencloudsim_node/auth_controller.dart';

import 'fakes.dart';

void main() {
  test(
    'restore with no saved token shows signed out without calling /api/me',
    () async {
      final api = FakeAuthApi();
      final store = MemoryTokenStore();
      final auth = AuthController(api: api, store: store);

      await auth.restore();

      expect(auth.status, AuthStatus.signedOut);
      expect(api.meCalls, isEmpty);
      auth.dispose();
    },
  );

  test('restore keeps a valid saved token signed in', () async {
    final api = FakeAuthApi()..meValue = true;
    final store = MemoryTokenStore('saved-token');
    final auth = AuthController(api: api, store: store);

    await auth.restore();

    expect(auth.status, AuthStatus.signedIn);
    expect(auth.token, 'saved-token');
    expect(api.meCalls, ['saved-token']);
    auth.dispose();
  });

  test('restore clears saved token when /api/me returns 401', () async {
    final api = FakeAuthApi()..meValue = false;
    final store = MemoryTokenStore('expired-token');
    final auth = AuthController(api: api, store: store);

    await auth.restore();

    expect(auth.status, AuthStatus.signedOut);
    expect(auth.token, isNull);
    expect(auth.notice, contains('Session expired'));
    expect(store.token, isNull);
    auth.dispose();
  });

  test(
    'restore keeps saved token when /api/me cannot reach the server',
    () async {
      final api = FakeAuthApi()..meError = Exception('offline');
      final store = MemoryTokenStore('saved-token');
      final auth = AuthController(api: api, store: store);

      await auth.restore();

      expect(auth.status, AuthStatus.signedIn);
      expect(auth.token, 'saved-token');
      auth.dispose();
    },
  );

  test('restore reports a storage read failure as signed out', () async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore()..failRead = true;
    final auth = AuthController(api: api, store: store);

    await auth.restore();

    expect(auth.status, AuthStatus.signedOut);
    expect(auth.error, isNotNull);
    auth.dispose();
  });

  test('signIn trims email, stores token and becomes signed in', () async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore();
    final auth = AuthController(api: api, store: store);

    await auth.signIn('  host@example.com  ', 'password123');

    expect(api.logins.single.email, 'host@example.com');
    expect(api.logins.single.password, 'password123');
    expect(store.token, 'token-1');
    expect(auth.token, 'token-1');
    expect(auth.status, AuthStatus.signedIn);
    expect(auth.busy, isFalse);
    auth.dispose();
  });

  test('signIn rejects empty fields without calling the API', () async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore();
    final auth = AuthController(api: api, store: store);

    await auth.signIn('   ', 'password123');

    expect(api.logins, isEmpty);
    expect(auth.status, AuthStatus.loading);
    expect(auth.error, isNotNull);
    auth.dispose();
  });

  test('signIn shows the API error message on rejected credentials', () async {
    final api = FakeAuthApi()
      ..loginError = const AuthApiException(
        'invalid email or password',
        unauthorized: true,
      );
    final store = MemoryTokenStore();
    final auth = AuthController(api: api, store: store);

    await auth.signIn('host@example.com', 'wrong-password');

    expect(auth.status, AuthStatus.loading);
    expect(auth.token, isNull);
    expect(store.token, isNull);
    expect(auth.error, 'invalid email or password');
    expect(auth.busy, isFalse);
    auth.dispose();
  });

  test('signIn does not sign in when the token cannot be saved', () async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore()..failWrite = true;
    final auth = AuthController(api: api, store: store);

    await auth.signIn('host@example.com', 'password123');

    expect(auth.status, AuthStatus.loading);
    expect(auth.token, isNull);
    expect(auth.error, isNotNull);
    auth.dispose();
  });

  test('signOut clears the token locally and logs out on the server', () async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore('saved-token');
    final auth = AuthController(api: api, store: store);
    await auth.restore();

    await auth.signOut();

    expect(auth.status, AuthStatus.signedOut);
    expect(auth.token, isNull);
    expect(store.token, isNull);
    expect(api.logouts, ['saved-token']);
    auth.dispose();
  });

  test('signOut still clears the token when logout fails', () async {
    final api = FakeAuthApi()..logoutError = Exception('offline');
    final store = MemoryTokenStore('saved-token');
    final auth = AuthController(api: api, store: store);
    await auth.restore();

    await auth.signOut();

    expect(auth.status, AuthStatus.signedOut);
    expect(auth.token, isNull);
    expect(store.token, isNull);
    auth.dispose();
  });

  test(
    'sessionRejected clears the token and shows the expired notice once',
    () async {
      final api = FakeAuthApi();
      final store = MemoryTokenStore('saved-token');
      final auth = AuthController(api: api, store: store);
      await auth.restore();
      var notifications = 0;
      auth.addListener(() => notifications++);

      await auth.sessionRejected();
      await auth.sessionRejected();

      expect(auth.status, AuthStatus.signedOut);
      expect(auth.token, isNull);
      expect(store.token, isNull);
      expect(auth.notice, contains('Session expired'));
      expect(notifications, 1);
      auth.dispose();
    },
  );
}
