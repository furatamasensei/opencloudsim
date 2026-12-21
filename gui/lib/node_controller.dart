import 'dart:async';

import 'package:flutter/foundation.dart';

/// Node session state for the window: running or stopped, plus its log lines.
///
/// shortcut: node output is mocked with a timer, replace with the real node process when wiring it in.
class NodeController extends ChangeNotifier {
  static const maxLines = 1000;

  bool _running = false;
  final List<String> _lines = [];
  Timer? _mock;
  int _tick = 0;

  bool get running => _running;
  List<String> get lines => List.unmodifiable(_lines);

  void toggle() {
    if (_running) {
      _mock?.cancel();
      _mock = null;
      _running = false;
      _log('node stopped');
    } else {
      _running = true;
      _log('node started');
      _mock = Timer.periodic(const Duration(seconds: 1), (_) => _log('[mock] simulator heartbeat #${++_tick}'));
    }
  }

  void _log(String message) {
    final now = DateTime.now();
    String two(int n) => n.toString().padLeft(2, '0');
    _lines.add('${two(now.hour)}:${two(now.minute)}:${two(now.second)}  $message');
    if (_lines.length > maxLines) _lines.removeRange(0, _lines.length - maxLines);
    notifyListeners();
  }

  @override
  void dispose() {
    _mock?.cancel();
    super.dispose();
  }
}
