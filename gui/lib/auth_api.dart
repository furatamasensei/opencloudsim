import 'dart:convert';
import 'dart:io';

class AuthApiException implements Exception {
  const AuthApiException(this.message, {this.unauthorized = false});

  final String message;
  final bool unauthorized;

  @override
  String toString() => message;
}

abstract interface class AuthApi {
  Future<String> login({required String email, required String password});
  Future<bool> me(String token);
  Future<void> logout(String token);
}

class HttpAuthApi implements AuthApi {
  HttpAuthApi({required String server, HttpClient? client})
    : _base = server.trim().replaceFirst(RegExp(r'/+$'), ''),
      _client = client ?? HttpClient() {
    if (_base.isEmpty) {
      throw ArgumentError.value(server, 'server', 'must not be empty');
    }
  }

  final String _base;
  final HttpClient _client;

  Uri _uri(String path) => Uri.parse('$_base$path');

  @override
  Future<String> login({
    required String email,
    required String password,
  }) async {
    final request = await _client.postUrl(_uri('/api/auth/login'));
    request.headers.contentType = ContentType.json;
    request.write(jsonEncode({'email': email, 'password': password}));
    final response = await request.close();
    final body = await utf8.decoder.bind(response).join();
    if (response.statusCode >= 200 && response.statusCode < 300) {
      final decoded = jsonDecode(body);
      if (decoded is Map &&
          decoded['token'] is String &&
          (decoded['token'] as String).isNotEmpty) {
        return decoded['token'] as String;
      }
      throw const AuthApiException('Invalid response from server');
    }
    throw AuthApiException(
      _message(body, response.statusCode),
      unauthorized: response.statusCode == 401,
    );
  }

  @override
  Future<bool> me(String token) async {
    final request = await _client.getUrl(_uri('/api/me'));
    request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
    final response = await request.close();
    final body = await utf8.decoder.bind(response).join();
    if (response.statusCode == 200) return true;
    if (response.statusCode == 401) return false;
    throw AuthApiException(
      _message(body, response.statusCode),
      unauthorized: response.statusCode == 401,
    );
  }

  @override
  Future<void> logout(String token) async {
    final request = await _client.postUrl(_uri('/api/auth/logout'));
    request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
    final response = await request.close();
    final body = await utf8.decoder.bind(response).join();
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw AuthApiException(
        _message(body, response.statusCode),
        unauthorized: response.statusCode == 401,
      );
    }
  }

  static String _message(String body, int statusCode) {
    try {
      final decoded = jsonDecode(body);
      if (decoded is Map &&
          decoded['error'] is String &&
          (decoded['error'] as String).trim().isNotEmpty) {
        return decoded['error'] as String;
      }
    } catch (_) {}
    return 'Request failed ($statusCode)';
  }
}
