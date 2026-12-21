import 'dart:async';
import 'dart:convert';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:opencloudsim_node/node_controller.dart';

import 'fakes.dart';

void main() {
  test('start launches the node with relay url and token in env only, and parses events', () async {
    final process = FakeNodeProcess();
    addTearDown(process.close);
    String? seenExecutable;
    List<String>? seenArguments;
    Map<String, String>? seenEnvironment;
    final node = NodeController(
      executable: '/bundle/opencloudsim-node',
      serverUrl: 'https://sim.example.test/',
      startProcess:
          ({
            required String executable,
            required List<String> arguments,
            required Map<String, String> environment,
          }) async {
            seenExecutable = executable;
            seenArguments = arguments;
            seenEnvironment = environment;
            return process;
          },
    );
    addTearDown(node.dispose);

    await node.start('secret-token');

    expect(node.running, isTrue);
    expect(seenExecutable, '/bundle/opencloudsim-node');
    expect(seenArguments, ['--relay', 'wss://sim.example.test']);
    expect(seenArguments, isNot(contains('secret-token')));
    expect(seenEnvironment!['OCS_TOKEN'], 'secret-token');

    process.emit(jsonEncode({'event': 'log', 'line': 'hello from node'}));
    process.emitError('raw stderr line');
    process.emit(jsonEncode({'event': 'status', 'status': 'online'}));
    process.emit(jsonEncode({'event': 'renter', 'connected': true}));
    await pumpEventQueue();

    expect(node.lines.any((line) => line.endsWith('hello from node')), isTrue);
    expect(node.lines.any((line) => line.endsWith('raw stderr line')), isTrue);
    expect(node.status, 'online');
    expect(node.renterConnected, isTrue);
    expect(
      node.lines.any(
        (line) =>
            RegExp(r'^\d{2}:\d{2}:\d{2}  renter connected$').hasMatch(line),
      ),
      isTrue,
    );

    process.emit(jsonEncode({'event': 'renter', 'connected': false}));
    await pumpEventQueue();

    expect(node.renterConnected, isFalse);
    expect(
      node.lines.any(
        (line) =>
            RegExp(r'^\d{2}:\d{2}:\d{2}  renter disconnected$').hasMatch(line),
      ),
      isTrue,
    );

    process.emit('not json at all');
    await pumpEventQueue();
    expect(node.lines.any((line) => line.endsWith('not json at all')), isTrue);

    process.exit(0);
    await pumpEventQueue();

    expect(node.running, isFalse);
    expect(node.renterConnected, isFalse);
    expect(node.status, 'offline');
    expect(node.lines.last, endsWith('node stopped'));
  });

  test('start logs a launch failure and stays stopped', () async {
    final node = NodeController(
      executable: 'missing-node',
      serverUrl: 'https://sim.example.test',
      startProcess:
          ({
            required String executable,
            required List<String> arguments,
            required Map<String, String> environment,
          }) async {
            throw StateError('binary missing');
          },
    );
    addTearDown(node.dispose);

    await node.start('secret-token');

    expect(node.running, isFalse);
    expect(node.lines.last, contains('node failed to start'));
  });

  test('stop sends stop on stdin and waits for process exit', () async {
    final process = FakeNodeProcess();
    addTearDown(process.close);
    final node = NodeController(
      executable: 'node',
      serverUrl: 'http://localhost:8787',
      startProcess: ({
        required String executable,
        required List<String> arguments,
        required Map<String, String> environment,
      }) async => process,
    );
    addTearDown(node.dispose);
    await node.start('token');

    final stopping = node.stop();
    await pumpEventQueue();

    expect(process.writes, ['stop\n']);
    expect(node.running, isTrue);

    process.exit(0);
    await stopping;

    expect(node.running, isFalse);
    expect(node.lines.last, endsWith('node stopped'));
  });

  test('stop kills the node when it does not exit within 5 seconds', () {
    fakeAsync((async) {
      final process = FakeNodeProcess();
      final node = NodeController(
        executable: 'node',
        serverUrl: 'http://localhost:8787',
        startProcess: ({
          required String executable,
          required List<String> arguments,
          required Map<String, String> environment,
        }) async => process,
      );
      unawaited(node.start('token'));
      async.flushMicrotasks();
      expect(node.running, isTrue);

      unawaited(node.stop());
      async.flushMicrotasks();
      expect(process.writes, ['stop\n']);
      expect(process.killed, isFalse);

      async.elapse(const Duration(seconds: 4));
      expect(process.killed, isFalse);
      async.elapse(const Duration(seconds: 1));
      expect(process.killed, isTrue);

      process.exit(-9);
      async.flushMicrotasks();
      expect(node.running, isFalse);
      node.dispose();
      unawaited(process.close());
      async.flushMicrotasks();
    });
  });

  test('stop requested while the process is still launching kills it when it appears', () async {
    final process = FakeNodeProcess();
    addTearDown(process.close);
    final gate = Completer<NodeProcess>();
    final node = NodeController(
      executable: 'node',
      serverUrl: 'https://sim.example.test',
      startProcess: ({
        required String executable,
        required List<String> arguments,
        required Map<String, String> environment,
      }) => gate.future,
    );
    addTearDown(node.dispose);

    final launching = node.start('token');
    await pumpEventQueue();
    await node.stop();
    gate.complete(process);
    await launching;
    await pumpEventQueue();

    expect(node.running, isFalse);
    expect(process.killed, isTrue);
  });

  test(
    'reports an auth failure from node output once without logging the token',
    () async {
      final process = FakeNodeProcess();
      addTearDown(process.close);
      var failures = 0;
      final node = NodeController(
        executable: 'node',
        serverUrl: 'https://sim.example.test',
        onAuthFailure: () => failures++,
        startProcess: ({
          required String executable,
          required List<String> arguments,
          required Map<String, String> environment,
        }) async => process,
      );
      addTearDown(node.dispose);
      await node.start('secret-token');

      process.emit(
        jsonEncode({
          'event': 'log',
          'line': '[relay] auth failed: 401 Unauthorized',
        }),
      );
      process.emit('401 Unauthorized');
      await pumpEventQueue();

      expect(failures, 1);
      expect(
        node.lines.any((line) => line.contains('401 Unauthorized')),
        isTrue,
      );
      expect(node.lines.join('\n'), isNot(contains('secret-token')));
    },
  );

  test('ignores malformed JSON shapes and logs them as-is', () async {
    final process = FakeNodeProcess();
    addTearDown(process.close);
    final node = NodeController(
      executable: 'node',
      serverUrl: 'https://sim.example.test',
      startProcess: ({
        required String executable,
        required List<String> arguments,
        required Map<String, String> environment,
      }) async => process,
    );
    addTearDown(node.dispose);
    await node.start('token');

    process.emit(jsonEncode({'event': 'renter', 'connected': 'yes'}));
    process.emit(jsonEncode({'event': 'unknown', 'value': 1}));
    await pumpEventQueue();

    expect(node.renterConnected, isFalse);
    expect(
      node.lines.any(
        (line) => line.endsWith('{"event":"renter","connected":"yes"}'),
      ),
      isTrue,
    );
    expect(
      node.lines.any((line) => line.endsWith('{"event":"unknown","value":1}')),
      isTrue,
    );
  });

  test('keeps only the most recent 1000 lines', () async {
    final process = FakeNodeProcess();
    addTearDown(process.close);
    final node = NodeController(
      executable: 'node',
      serverUrl: 'https://sim.example.test',
      startProcess: ({
        required String executable,
        required List<String> arguments,
        required Map<String, String> environment,
      }) async => process,
    );
    addTearDown(node.dispose);
    await node.start('token');

    for (var i = 0; i < 1200; i++) {
      process.emit(jsonEncode({'event': 'log', 'line': 'line $i'}));
    }
    await pumpEventQueue();

    expect(node.lines.length, NodeController.maxLines);
    expect(node.lines.first, isNot(contains('line 0')));
    expect(node.lines.last, endsWith('line 1199'));
  });
}
