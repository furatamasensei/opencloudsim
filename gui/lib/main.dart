import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'auth_api.dart';
import 'auth_controller.dart';
import 'node_controller.dart';
import 'server_config.dart';
import 'token_store.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const NodeApp());
}

class NodeApp extends StatefulWidget {
  const NodeApp({super.key, this.auth, this.node});

  final AuthController? auth;
  final NodeController? node;

  @override
  State<NodeApp> createState() => _NodeAppState();
}

class _NodeAppState extends State<NodeApp> {
  late final AuthController _auth;
  late final NodeController _node;

  @override
  void initState() {
    super.initState();
    _auth =
        widget.auth ??
        AuthController(
          api: HttpAuthApi(server: ServerConfig.server),
          store: SecureTokenStore(),
        );
    _node =
        widget.node ??
        NodeController(
          executable: ServerConfig.nodeBinary,
          serverUrl: ServerConfig.server,
        );
    _node.onAuthFailure = _onNodeAuthFailure;
    unawaited(_auth.restore());
  }

  void _onNodeAuthFailure() {
    unawaited(_stopNode());
    unawaited(_auth.sessionRejected());
  }

  Future<void> _stopNode() async {
    await _node.stop();
  }

  Future<void> _signOut() async {
    await _stopNode();
    await _auth.signOut();
  }

  @override
  void dispose() {
    _node.dispose();
    _auth.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'OpenCloudSim Node',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: Colors.blue, useMaterial3: true),
      home: ListenableBuilder(
        listenable: _auth,
        builder: (context, _) {
          switch (_auth.status) {
            case AuthStatus.loading:
              return const Scaffold(
                body: Center(child: CircularProgressIndicator()),
              );
            case AuthStatus.signedOut:
              return SignInScreen(auth: _auth);
            case AuthStatus.signedIn:
              return NodeScreen(auth: _auth, node: _node, onSignOut: _signOut);
          }
        },
      ),
    );
  }
}

class SignInScreen extends StatefulWidget {
  const SignInScreen({super.key, required this.auth});

  final AuthController auth;

  @override
  State<SignInScreen> createState() => _SignInScreenState();
}

class _SignInScreenState extends State<SignInScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    await widget.auth.signIn(_email.text, _password.text);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      body: Center(
        child: SizedBox(
          width: 340,
          child: ListenableBuilder(
            listenable: widget.auth,
            builder: (context, _) {
              final busy = widget.auth.busy;
              return Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(
                    'OpenCloudSim Node',
                    style: theme.textTheme.headlineSmall,
                  ),
                  const SizedBox(height: 8),
                  const Text('Sign in to put this Mac online.'),
                  if (widget.auth.notice != null) ...[
                    const SizedBox(height: 12),
                    Text(
                      widget.auth.notice!,
                      style: TextStyle(color: theme.colorScheme.primary),
                    ),
                  ],
                  const SizedBox(height: 20),
                  TextField(
                    controller: _email,
                    enabled: !busy,
                    keyboardType: TextInputType.emailAddress,
                    textInputAction: TextInputAction.next,
                    decoration: const InputDecoration(labelText: 'Email'),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _password,
                    enabled: !busy,
                    obscureText: true,
                    textInputAction: TextInputAction.done,
                    onSubmitted: (_) => _submit(),
                    decoration: const InputDecoration(labelText: 'Password'),
                  ),
                  if (widget.auth.error != null) ...[
                    const SizedBox(height: 12),
                    Text(
                      widget.auth.error!,
                      style: TextStyle(color: theme.colorScheme.error),
                    ),
                  ],
                  const SizedBox(height: 20),
                  FilledButton(
                    onPressed: busy ? null : _submit,
                    child: busy
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Text('Sign in'),
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

class NodeScreen extends StatefulWidget {
  const NodeScreen({
    super.key,
    required this.auth,
    required this.node,
    required this.onSignOut,
  });

  final AuthController auth;
  final NodeController node;
  final Future<void> Function() onSignOut;

  @override
  State<NodeScreen> createState() => _NodeScreenState();
}

class _NodeScreenState extends State<NodeScreen> {
  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    widget.node.addListener(_onLog);
  }

  @override
  void dispose() {
    widget.node.removeListener(_onLog);
    _scroll.dispose();
    super.dispose();
  }

  void _onLog() {
    // Follow new lines only when the user is already at the bottom, so scrolling up stays put.
    final atBottom = !_scroll.hasClients || _scroll.position.extentAfter < 24;
    setState(() {});
    if (atBottom) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_scroll.hasClients) {
          _scroll.jumpTo(_scroll.position.maxScrollExtent);
        }
      });
    }
  }

  Future<void> _toggle() async {
    final node = widget.node;
    if (node.running) {
      if (node.renterConnected) {
        final confirmed = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('Node is being rented'),
            content: const Text(
              'A developer is currently using this node. Stop anyway?',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(false),
                child: const Text('Cancel'),
              ),
              FilledButton(
                onPressed: () => Navigator.of(context).pop(true),
                child: const Text('Stop node'),
              ),
            ],
          ),
        );
        if (confirmed != true) return;
      }
      await node.stop();
    } else {
      final token = widget.auth.token;
      if (token != null) {
        await node.start(token);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final node = widget.node;
    final lines = node.lines;
    return Scaffold(
      body: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                FilledButton.icon(
                  onPressed: _toggle,
                  icon: Icon(node.running ? Icons.stop : Icons.play_arrow),
                  label: Text(node.running ? 'Stop' : 'Start'),
                  style: FilledButton.styleFrom(
                    backgroundColor: node.running ? Colors.red.shade700 : null,
                  ),
                ),
                const Spacer(),
                TextButton(
                  onPressed: widget.onSignOut,
                  child: const Text('Sign out'),
                ),
              ],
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
