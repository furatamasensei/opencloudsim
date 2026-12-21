import 'package:material_ui/material_ui.dart';

import 'node_controller.dart';

void main() => runApp(const NodeApp());

class NodeApp extends StatelessWidget {
  const NodeApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'OpenCloudSim Node',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: Colors.blue, useMaterial3: true),
      home: const NodeScreen(),
    );
  }
}

class NodeScreen extends StatefulWidget {
  const NodeScreen({super.key});

  @override
  State<NodeScreen> createState() => _NodeScreenState();
}

class _NodeScreenState extends State<NodeScreen> {
  final _node = NodeController();
  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    _node.addListener(_onLog);
  }

  void _onLog() {
    // Follow new lines only when the user is already at the bottom, so scrolling up stays put.
    final atBottom = !_scroll.hasClients || _scroll.position.extentAfter < 24;
    setState(() {});
    if (atBottom) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_scroll.hasClients) _scroll.jumpTo(_scroll.position.maxScrollExtent);
      });
    }
  }

  @override
  void dispose() {
    _node.dispose();
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final lines = _node.lines;
    return Scaffold(
      body: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            FilledButton.icon(
              onPressed: _node.toggle,
              icon: Icon(_node.running ? Icons.stop : Icons.play_arrow),
              label: Text(_node.running ? 'Stop' : 'Start'),
              style: FilledButton.styleFrom(
                backgroundColor: _node.running ? Colors.red.shade700 : null,
              ),
            ),
            const SizedBox(height: 16),
            Expanded(
              child: Container(
                width: double.infinity,
                decoration: BoxDecoration(
                  color: const Color(0xFF111418),
                  borderRadius: BorderRadius.circular(8),
                ),
                padding: const EdgeInsets.all(12),
                child: SelectionArea(
                  child: ListView.builder(
                    controller: _scroll,
                    itemCount: lines.length,
                    itemBuilder: (context, i) => Text(
                      lines[i],
                      style: const TextStyle(
                        fontFamily: 'monospace',
                        fontFamilyFallback: ['Consolas', 'Menlo'],
                        fontSize: 13,
                        color: Color(0xFFD6DEE6),
                        height: 1.4,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
