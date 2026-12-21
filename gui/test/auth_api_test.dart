import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:opencloudsim_node/auth_api.dart';

Future<HttpServer> serve(
  Future<void> Function(HttpRequest request) handler,
) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((request) async {
    try {
      await handler(request);
    } catch (_) {
      try {
        await request.response.close();
      } catch (_) {}
    }
  });
  addTearDown(() => server.close(force: true));
  return server;
}

String baseUrl(HttpServer server) =>
    'http://${server.address.address}:${server.port}';

void main() {
  setUp(() {
    HttpOverrides.global = null;
  });

  test('login posts JSON credentials and returns the token', () async {
    final seen = <String, Object?>{};
    final server = await serve((request) async {
      seen['method'] = request.method;
      seen['path'] = request.uri.path;
      seen['contentType'] = request.headers.contentType?.mimeType;
      seen['body'] = await utf8.decoder.bind(request).join();
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({
          'token': 'tok-1',
          'account': {'id': 'a1', 'email': 'host@example.com'},
        }),
      );
      await request.response.close();
    });
    final api = HttpAuthApi(server: '${baseUrl(server)}/');

    final token = await api.login(
      email: 'host@example.com',
      password: 'password123',
    );

    expect(token, 'tok-1');
    expect(seen['method'], 'POST');
    expect(seen['path'], '/api/auth/login');
    expect(seen['contentType'], 'application/json');
    expect(jsonDecode(seen['body'] as String), {
      'email': 'host@example.com',
      'password': 'password123',
    });
  });

  test('login surfaces the server error message on 401', () async {
    final server = await serve((request) async {
      request.response.statusCode = 401;
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({'error': 'invalid email or password'}),
      );
      await request.response.close();
    });
    final api = HttpAuthApi(server: baseUrl(server));

    await expectLater(
      api.login(email: 'host@example.com', password: 'wrong'),
      throwsA(
        isA<AuthApiException>()
            .having((e) => e.message, 'message', 'invalid email or password')
            .having((e) => e.unauthorized, 'unauthorized', true),
      ),
    );
  });

  test('login rejects a response without a token', () async {
    final server = await serve((request) async {
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({
          'account': {'id': 'a1'},
        }),
      );
      await request.response.close();
    });
    final api = HttpAuthApi(server: baseUrl(server));

    await expectLater(
      api.login(email: 'host@example.com', password: 'password123'),
      throwsA(isA<AuthApiException>()),
    );
  });

  test('me sends the bearer token and reports 200 as valid', () async {
    String? authorization;
    final server = await serve((request) async {
      authorization = request.headers.value(HttpHeaders.authorizationHeader);
      request.response.headers.contentType = ContentType.json;
      request.response.write(
        jsonEncode({
          'account': {'id': 'a1', 'email': 'host@example.com'},
        }),
      );
      await request.response.close();
    });
    final api = HttpAuthApi(server: baseUrl(server));

    expect(await api.me('saved-token'), isTrue);
    expect(authorization, 'Bearer saved-token');
  });

  test('me reports 401 as invalid', () async {
    final server = await serve((request) async {
      request.response.statusCode = 401;
      request.response.write(jsonEncode({'error': 'unauthorized'}));
      await request.response.close();
    });
    final api = HttpAuthApi(server: baseUrl(server));

    expect(await api.me('expired-token'), isFalse);
  });

  test('logout posts with the bearer token', () async {
    String? method;
    String? path;
    String? authorization;
    final server = await serve((request) async {
      method = request.method;
      path = request.uri.path;
      authorization = request.headers.value(HttpHeaders.authorizationHeader);
      request.response.headers.contentType = ContentType.json;
      request.response.write(jsonEncode({'ok': true}));
      await request.response.close();
    });
    final api = HttpAuthApi(server: baseUrl(server));

    await api.logout('saved-token');

    expect(method, 'POST');
    expect(path, '/api/auth/logout');
    expect(authorization, 'Bearer saved-token');
  });
}
