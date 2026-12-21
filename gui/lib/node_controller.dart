import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

import 'server_config.dart';

abstract interface class NodeProcess {
  Stream<String> get stdout;
  Stream<String> get stderr;
  Future<int> get exitCode;
  Future<void> write(String data);
  void kill();
}

typedef NodeProcessStarter = Future<NodeProcess> Function({
  required String executable,
  required List<String> arguments,
  required Map<String, String> environment,
});

class IONodeProcess implements NodeProcess {
  IONodeProcess(this._process)
    : stdout = _process.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter()),
      stderr = _process.stderr
          .transform(utf8.decoder)
          .transform(const LineSplitter());

  final Process _process;

  @override
  final Stream<String> stdout;

  @override
  final Stream<String> stderr;

  @override
  Future<int> get exitCode => _process.exitCode;

  @override
  Future<void> write(String data) async {
    _process.stdin.write(data);
    await _process.stdin.flush();
  }

  @override
  void kill() {
    _process.kill(
      Platform.isWindows ? ProcessSignal.sigterm : ProcessSignal.sigkill,
    );
  }
}

Future<NodeProcess> startIONodeProcess({
  required String executable,
  required List<String> arguments,
  required Map<String, String> environment,
}) async {
  final process = await Process.start(
    executable,
    arguments,
    environment: environment,
  );
  return IONodeProcess(process);
}

class NodeController extends ChangeNotifier {
  NodeController({
    String? executable,
    String? serverUrl,
    NodeProcessStarter? startProcess,
    this.onAuthFailure,
  }) : _executable = executable ?? ServerConfig.nodeBinary,
       _serverUrl = serverUrl ?? ServerConfig.server,
       _startProcess = startProcess ?? startIONodeProcess;

  static const maxLines = 1000;
  static const stopTimeout = Duration(seconds: 5);

  final String _executable;
  final String _serverUrl;
  final NodeProcessStarter _startProcess;
  void Function()? onAuthFailure;

  bool _running = false;
  bool _starting = false;
  bool _stopping = false;
  bool _stopRequested = false;
  bool _renterConnected = false;
  bool _authFailureReported = false;
  bool _disposed = false;
  String _status = 'offline';
  NodeProcess? _process;
  Timer? _killTimer;
  Completer<void>? _stopDone;
  final List<StreamSubscription<String>> _subscriptions = [];
  final List<String> _lines = [];

  bool get running => _running;
  bool get renterConnected => _renterConnected;
  String get status => _status;
  List<String> get lines => List.unmodifiable(_lines);

  Future<void> start(String token) async {
    if (_disposed || _running || _starting || _stopping || token.isEmpty) {
      return;
    }
    _starting = true;
    _stopRequested = false;
    NodeProcess process;
    try {
      process = await _startProcess(
        executable: _executable,
        arguments: ['--relay', ServerConfig.relayUrl(_serverUrl)],
        environment: {...Platform.environment, 'OCS_TOKEN': token},
      );
    } catch (_) {
      _starting = false;
      if (!_disposed) {
        _status = 'offline';
        _log('node failed to start');
      }
      return;
    }
    _starting = false;
    if (_disposed || _stopRequested) {
      _stopRequested = false;
      try {
        process.kill();
      } catch (_) {}
      return;
    }
    _process = process;
    _running = true;
    _status = 'connecting';
    _renterConnected = false;
    _authFailureReported = false;
    _log('node started');
    _subscriptions.add(process.stdout.listen(_onOutput));
    _subscriptions.add(process.stderr.listen(_onOutput));
    unawaited(_watchExit(process));
  }

  Future<void> stop() async {
    final process = _process;
    if (process == null) {
      if (_starting) _stopRequested = true;
      return;
    }
    if (_stopping) {
      await _stopDone?.future;
      return;
    }
    _stopping = true;
    final done = Completer<void>();
    _stopDone = done;
    _killTimer = Timer(stopTimeout, () {
      if (!_disposed && identical(_process, process)) {
        try {
          process.kill();
        } catch (_) {}
      }
    });
    unawaited(_sendStop(process));
    await done.future;
  }

  Future<void> _sendStop(NodeProcess process) async {
    try {
      await process.write('stop\n');
    } catch (_) {}
  }

  Future<void> _watchExit(NodeProcess process) async {
    try {
      await process.exitCode;
    } catch (_) {}
    if (_disposed || !identical(_process, process)) {
      return;
    }
    _handleExit();
  }

  void _handleExit() {
    _killTimer?.cancel();
    _killTimer = null;
    final subscriptions = List.of(_subscriptions);
    _subscriptions.clear();
    for (final subscription in subscriptions) {
      unawaited(subscription.cancel());
    }
    _process = null;
    _running = false;
    _stopping = false;
    _status = 'offline';
    _renterConnected = false;
    _log('node stopped');
    final done = _stopDone;
    _stopDone = null;
    if (done != null && !done.isCompleted) done.complete();
  }

  void _onOutput(String line) {
    if (_disposed || line.isEmpty) {
      return;
    }
    final decoded = _tryDecode(line);
    if (decoded is Map) {
      final event = decoded['event'];
      if (event == 'log' && decoded['line'] is String) {
        final message = decoded['line'] as String;
        _log(message);
        _checkAuthFailure(message);
        return;
      }
      if (event == 'status' && decoded['status'] is String) {
        _status = decoded['status'] as String;
        notifyListeners();
        return;
      }
      if (event == 'renter' && decoded['connected'] is bool) {
        final connected = decoded['connected'] as bool;
        _renterConnected = connected;
        _log(connected ? 'renter connected' : 'renter disconnected');
        return;
      }
    }
    _log(line);
    _checkAuthFailure(line);
  }

  Object? _tryDecode(String line) {
    try {
      return jsonDecode(line);
    } catch (_) {
      return null;
    }
  }

  void _checkAuthFailure(String message) {
    if (_authFailureReported) return;
    final lower = message.toLowerCase();
    final authWord =
        lower.contains('auth') ||
        lower.contains('token') ||
        lower.contains('unauthorized');
    final failureWord =
        lower.contains('fail') ||
        lower.contains('invalid') ||
        lower.contains('expired') ||
        lower.contains('reject') ||
        lower.contains('401');
    if (!(lower.contains('401') ||
        lower.contains('unauthorized') ||
        (authWord && failureWord))) {
      return;
    }
    _authFailureReported = true;
    onAuthFailure?.call();
  }

  void _log(String message) {
    final now = DateTime.now();
    String two(int n) => n.toString().padLeft(2, '0');
    _lines.add(
      '${two(now.hour)}:${two(now.minute)}:${two(now.second)}  $message',
    );
    if (_lines.length > maxLines) {
      _lines.removeRange(0, _lines.length - maxLines);
    }
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _killTimer?.cancel();
    _killTimer = null;
    for (final subscription in _subscriptions) {
      unawaited(subscription.cancel());
    }
    _subscriptions.clear();
    final process = _process;
    _process = null;
    _running = false;
    if (process != null) {
      try {
        process.kill();
      } catch (_) {}
    }
    final done = _stopDone;
    _stopDone = null;
    if (done != null && !done.isCompleted) done.complete();
    super.dispose();
  }
}
