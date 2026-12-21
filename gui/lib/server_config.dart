import 'dart:io';

abstract final class ServerConfig {
  static const String server = String.fromEnvironment(
    'OCS_SERVER',
    defaultValue: 'https://sim.atomiklabs.org',
  );

  static const String _nodeBin = String.fromEnvironment('OCS_NODE_BIN');

  static String get nodeBinary {
    if (_nodeBin.isNotEmpty) return _nodeBin;
    final dir = File(Platform.resolvedExecutable).parent.path;
    return '$dir${Platform.pathSeparator}opencloudsim-node';
  }

  static String relayUrl([String serverUrl = server]) {
    final trimmed = serverUrl.trim().replaceFirst(RegExp(r'/+$'), '');
    final parsed = Uri.parse(trimmed);
    final scheme = parsed.scheme == 'https'
        ? 'wss'
        : parsed.scheme == 'http'
        ? 'ws'
        : (parsed.scheme == 'ws' || parsed.scheme == 'wss')
        ? parsed.scheme
        : throw FormatException(
            'Unsupported server URL scheme: ${parsed.scheme}',
          );
    return parsed
        .replace(scheme: scheme)
        .toString()
        .replaceFirst(RegExp(r'/+$'), '');
  }
}
