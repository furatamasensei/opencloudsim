import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:opencloudsim_node/node_controller.dart';

void main() {
  test('toggle starts and stops the node and logs both', () {
    final node = NodeController();
    expect(node.running, isFalse);
    node.toggle();
    expect(node.running, isTrue);
    expect(node.lines.last, contains('node started'));
    node.toggle();
    expect(node.running, isFalse);
    expect(node.lines.last, contains('node stopped'));
    node.dispose();
  });

  test('mock output arrives every second while running and stops after stop', () {
    fakeAsync((async) {
      final node = NodeController();
      node.toggle();
      async.elapse(const Duration(seconds: 3));
      expect(node.lines.length, 4); // started + 3 mock lines
      node.toggle();
      final count = node.lines.length;
      async.elapse(const Duration(seconds: 5));
      expect(node.lines.length, count);
      node.dispose();
    });
  });

  test('keeps only the most recent 1000 lines', () {
    fakeAsync((async) {
      final node = NodeController();
      node.toggle();
      async.elapse(const Duration(seconds: 1200));
      expect(node.lines.length, NodeController.maxLines);
      expect(node.lines.first, isNot(contains('node started')));
      node.dispose();
    });
  });
}
