import 'package:flutter_test/flutter_test.dart';
import 'package:opencloudsim_node/server_config.dart';

void main() {
  test(
    'relayUrl converts http and https to ws and wss and trims trailing slashes',
    () {
      expect(
        ServerConfig.relayUrl('https://sim.atomiklabs.org'),
        'wss://sim.atomiklabs.org',
      );
      expect(
        ServerConfig.relayUrl('https://sim.atomiklabs.org///'),
        'wss://sim.atomiklabs.org',
      );
      expect(
        ServerConfig.relayUrl('http://localhost:8787/'),
        'ws://localhost:8787',
      );
      expect(ServerConfig.relayUrl('wss://example.test'), 'wss://example.test');
    },
  );

  test('relayUrl rejects unsupported schemes', () {
    expect(
      () => ServerConfig.relayUrl('ftp://example.test'),
      throwsFormatException,
    );
  });

  test('default node binary sits next to the app executable', () {
    expect(ServerConfig.nodeBinary, endsWith('opencloudsim-node'));
  });
}
