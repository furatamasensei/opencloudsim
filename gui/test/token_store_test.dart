import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:opencloudsim_node/token_store.dart';

void main() {
  test('stores, reads and clears the token', () async {
    FlutterSecureStorage.setMockInitialValues({});
    final store = SecureTokenStore();

    expect(await store.read(), isNull);
    await store.write('secret-token');
    expect(await store.read(), 'secret-token');
    await store.clear();
    expect(await store.read(), isNull);
  });
}
