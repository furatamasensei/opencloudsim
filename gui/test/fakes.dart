import 'dart:async';

import 'package:opencloudsim_node/auth_api.dart';
import 'package:opencloudsim_node/node_controller.dart';
import 'package:opencloudsim_node/token_store.dart';

class FakeAuthApi implements AuthApi {
  String token = 'token-1';
  bool meValue = true;
  Object? loginError;
  Object? meError;
  Object? logoutError;
  final List<({String email, String password})> logins = [];
  final List<String> meCalls = [];
  final List<String> logouts = [];

  @override
  Future<String> login({
    required String email,
    required String password,
  }) async {
    logins.add((email: email, password: password));
    if (loginError != null) throw loginError!;
    return token;
  }

  @override
  Future<bool> me(String token) async {
    meCalls.add(token);
    if (meError != null) throw meError!;
    return meValue;
  }

  @override
  Future<void> logout(String token) async {
    logouts.add(token);
    if (logoutError != null) throw logoutError!;
  }
}

class MemoryTokenStore implements TokenStore {
  MemoryTokenStore([this.token]);

  String? token;
  bool failRead = false;
  bool failWrite = false;
  bool failClear = false;

  @override
  Future<String?> read() async {
    if (failRead) throw StateError('read failed');
    return token;
  }

  @override
  Future<void> write(String token) async {
    if (failWrite) throw StateError('write failed');
    this.token = token;
  }

  @override
  Future<void> clear() async {
    if (failClear) throw StateError('clear failed');
    token = null;
  }
}

class FakeNodeProcess implements NodeProcess {
  final _stdout = StreamController<String>();
  final _stderr = StreamController<String>();
  final _exit = Completer<int>();
  final List<String> writes = [];
  bool killed = false;

  @override
  Stream<String> get stdout => _stdout.stream;

  @override
  Stream<String> get stderr => _stderr.stream;

  @override
  Future<int> get exitCode => _exit.future;

  @override
  Future<void> write(String data) async {
    writes.add(data);
  }

  @override
  void kill() {
    killed = true;
  }

  void emit(String line) => _stdout.add(line);

  void emitError(String line) => _stderr.add(line);

  void exit([int code = 0]) {
    if (!_exit.isCompleted) _exit.complete(code);
  }

  // Not awaited: close() on a stream nobody listened to never completes.
  Future<void> close() async {
    unawaited(_stdout.close());
    unawaited(_stderr.close());
  }
}
