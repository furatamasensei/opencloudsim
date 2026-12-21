import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:opencloudsim_node/auth_api.dart';
import 'package:opencloudsim_node/auth_controller.dart';
import 'package:opencloudsim_node/main.dart';
import 'package:opencloudsim_node/node_controller.dart';

import 'fakes.dart';

NodeController fakeNode(FakeNodeProcess process) => NodeController(
  executable: 'node',
  serverUrl: 'https://sim.example.test',
  startProcess: ({
    required String executable,
    required List<String> arguments,
    required Map<String, String> environment,
  }) async => process,
);

void main() {
  testWidgets(
    'signs in, starts the node, logs renter events and confirms stop while rented',
    (tester) async {
      final api = FakeAuthApi();
      final store = MemoryTokenStore();
      final auth = AuthController(api: api, store: store);
      final process = FakeNodeProcess();
      final node = fakeNode(process);

      await tester.pumpWidget(NodeApp(auth: auth, node: node));
      await tester.pumpAndSettle();

      expect(find.widgetWithText(FilledButton, 'Sign in'), findsOneWidget);
      expect(find.widgetWithText(FilledButton, 'Start'), findsNothing);

      await tester.enterText(find.byType(TextField).at(0), 'host@example.com');
      await tester.enterText(find.byType(TextField).at(1), 'password123');
      await tester.tap(find.widgetWithText(FilledButton, 'Sign in'));
      await tester.pumpAndSettle();

      expect(store.token, 'token-1');
      expect(find.widgetWithText(FilledButton, 'Start'), findsOneWidget);
      expect(find.text('Sign out'), findsOneWidget);

      await tester.tap(find.widgetWithText(FilledButton, 'Start'));
      await tester.pumpAndSettle();
      expect(node.running, isTrue);
      expect(find.widgetWithText(FilledButton, 'Stop'), findsOneWidget);

      process.emit(jsonEncode({'event': 'log', 'line': 'simulator online'}));
      process.emit(jsonEncode({'event': 'renter', 'connected': true}));
      // Stream events land in microtasks after the frame; settle so the rebuilt log is on screen.
      await tester.pumpAndSettle();
      expect(find.textContaining('simulator online'), findsOneWidget);
      expect(find.textContaining('renter connected'), findsOneWidget);

      await tester.tap(find.widgetWithText(FilledButton, 'Stop'));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsOneWidget);
      expect(find.textContaining('being rented'), findsOneWidget);
      expect(process.writes, isEmpty);

      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsNothing);
      expect(node.running, isTrue);

      await tester.tap(find.widgetWithText(FilledButton, 'Stop'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Stop node'));
      await tester.pumpAndSettle();
      expect(process.writes, ['stop\n']);
      expect(node.running, isTrue);

      process.exit(0);
      await tester.pumpAndSettle();
      expect(node.running, isFalse);
      expect(find.widgetWithText(FilledButton, 'Start'), findsOneWidget);
      expect(find.textContaining('node stopped'), findsOneWidget);
    },
  );

  testWidgets('stops directly without a dialog when nobody is renting', (
    tester,
  ) async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore('saved-token');
    final auth = AuthController(api: api, store: store);
    final process = FakeNodeProcess();
    final node = fakeNode(process);

    await tester.pumpWidget(NodeApp(auth: auth, node: node));
    await tester.pumpAndSettle();

    await tester.tap(find.widgetWithText(FilledButton, 'Start'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, 'Stop'));
    await tester.pumpAndSettle();

    expect(find.byType(AlertDialog), findsNothing);
    expect(process.writes, ['stop\n']);

    process.exit(0);
    await tester.pumpAndSettle();
    expect(find.widgetWithText(FilledButton, 'Start'), findsOneWidget);
  });

  testWidgets('sign out clears the token and returns to sign-in', (
    tester,
  ) async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore('saved-token');
    final auth = AuthController(api: api, store: store);
    final node = fakeNode(FakeNodeProcess());

    await tester.pumpWidget(NodeApp(auth: auth, node: node));
    await tester.pumpAndSettle();
    expect(find.widgetWithText(FilledButton, 'Start'), findsOneWidget);

    await tester.tap(find.text('Sign out'));
    await tester.pumpAndSettle();

    expect(find.widgetWithText(FilledButton, 'Sign in'), findsOneWidget);
    expect(store.token, isNull);
    expect(api.logouts, ['saved-token']);
  });

  testWidgets('/api/me 401 clears the token and returns to sign-in', (
    tester,
  ) async {
    final api = FakeAuthApi()..meValue = false;
    final store = MemoryTokenStore('expired-token');
    final auth = AuthController(api: api, store: store);
    final node = fakeNode(FakeNodeProcess());

    await tester.pumpWidget(NodeApp(auth: auth, node: node));
    await tester.pumpAndSettle();

    expect(find.widgetWithText(FilledButton, 'Sign in'), findsOneWidget);
    expect(find.textContaining('Session expired'), findsOneWidget);
    expect(store.token, isNull);
    expect(api.meCalls, ['expired-token']);
  });

  testWidgets('node auth failure clears the token and returns to sign-in', (
    tester,
  ) async {
    final api = FakeAuthApi();
    final store = MemoryTokenStore('saved-token');
    final auth = AuthController(api: api, store: store);
    final process = FakeNodeProcess();
    final node = fakeNode(process);

    await tester.pumpWidget(NodeApp(auth: auth, node: node));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, 'Start'));
    await tester.pumpAndSettle();

    process.emit(
      jsonEncode({
        'event': 'log',
        'line': '[relay] auth failed: 401 Unauthorized',
      }),
    );
    await tester.pumpAndSettle();

    expect(find.widgetWithText(FilledButton, 'Sign in'), findsOneWidget);
    expect(find.textContaining('Session expired'), findsOneWidget);
    expect(store.token, isNull);
    expect(process.writes, ['stop\n']);

    process.exit(0);
    await tester.pumpAndSettle();
    expect(node.running, isFalse);
  });

  testWidgets('shows the server error when sign-in is rejected', (
    tester,
  ) async {
    final api = FakeAuthApi()
      ..loginError = const AuthApiException(
        'invalid email or password',
        unauthorized: true,
      );
    final store = MemoryTokenStore();
    final auth = AuthController(api: api, store: store);
    final node = fakeNode(FakeNodeProcess());

    await tester.pumpWidget(NodeApp(auth: auth, node: node));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).at(0), 'host@example.com');
    await tester.enterText(find.byType(TextField).at(1), 'wrong-password');
    await tester.tap(find.widgetWithText(FilledButton, 'Sign in'));
    await tester.pumpAndSettle();

    expect(find.text('invalid email or password'), findsOneWidget);
    expect(store.token, isNull);
  });
}
