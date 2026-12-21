import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:opencloudsim_node/main.dart';

void main() {
  testWidgets('Start toggles to Stop and log lines appear', (tester) async {
    await tester.pumpWidget(const NodeApp());
    expect(find.widgetWithText(FilledButton, 'Start'), findsOneWidget);

    await tester.tap(find.text('Start'));
    await tester.pump();
    expect(find.widgetWithText(FilledButton, 'Stop'), findsOneWidget);
    expect(find.textContaining('node started'), findsOneWidget);

    await tester.pump(const Duration(seconds: 2));
    expect(find.textContaining('[mock]'), findsWidgets);

    await tester.tap(find.text('Stop'));
    await tester.pump();
    expect(find.widgetWithText(FilledButton, 'Start'), findsOneWidget);
    expect(find.textContaining('node stopped'), findsOneWidget);
  });
}
