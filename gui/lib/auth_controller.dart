import 'package:flutter/foundation.dart';

import 'auth_api.dart';
import 'token_store.dart';

enum AuthStatus { loading, signedOut, signedIn }

class AuthController extends ChangeNotifier {
  AuthController({required this.api, required this.store});

  final AuthApi api;
  final TokenStore store;

  AuthStatus _status = AuthStatus.loading;
  String? _token;
  String? _error;
  String? _notice;
  bool _busy = false;

  AuthStatus get status => _status;
  String? get token => _token;
  String? get error => _error;
  String? get notice => _notice;
  bool get busy => _busy;

  Future<void> restore() async {
    try {
      final saved = await store.read();
      if (saved == null || saved.isEmpty) {
        _status = AuthStatus.signedOut;
        notifyListeners();
        return;
      }
      var valid = true;
      try {
        valid = await api.me(saved);
      } catch (_) {
        // Keep the saved session when the server is unreachable; the node reports auth failures.
      }
      if (!valid) {
        await _clearStore();
        _token = null;
        _notice = 'Session expired. Sign in again.';
        _status = AuthStatus.signedOut;
        notifyListeners();
        return;
      }
      _token = saved;
      _status = AuthStatus.signedIn;
      notifyListeners();
    } catch (_) {
      _token = null;
      _error = 'Could not load saved session. Sign in again.';
      _status = AuthStatus.signedOut;
      notifyListeners();
    }
  }

  Future<void> signIn(String email, String password) async {
    if (_busy) return;
    final trimmed = email.trim();
    if (trimmed.isEmpty || password.isEmpty) {
      _error = 'Enter your email and password.';
      notifyListeners();
      return;
    }
    _busy = true;
    _error = null;
    _notice = null;
    notifyListeners();
    String? token;
    try {
      token = await api.login(email: trimmed, password: password);
    } on AuthApiException catch (error) {
      _error = error.message;
    } catch (_) {
      _error =
          'Could not reach the server. Check your connection and try again.';
    }
    if (token != null) {
      try {
        await store.write(token);
        _token = token;
        _status = AuthStatus.signedIn;
      } catch (_) {
        _error = 'Could not save your session. Try again.';
      }
    }
    _busy = false;
    notifyListeners();
  }

  Future<void> signOut() async {
    final token = _token;
    await _signOutLocally();
    if (token != null) {
      try {
        await api.logout(token);
      } catch (_) {}
    }
  }

  Future<void> sessionRejected() async {
    if (_status == AuthStatus.signedOut) return;
    await _signOutLocally(notice: 'Session expired. Sign in again.');
  }

  Future<void> _signOutLocally({String? notice}) async {
    await _clearStore();
    _token = null;
    _error = null;
    _notice = notice;
    _busy = false;
    _status = AuthStatus.signedOut;
    notifyListeners();
  }

  Future<void> _clearStore() async {
    try {
      await store.clear();
    } catch (_) {}
  }
}
