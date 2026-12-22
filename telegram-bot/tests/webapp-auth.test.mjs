import test from 'node:test';
import assert from 'node:assert/strict';
import { signTelegramInitData, verifyTelegramInitData } from '../src/webapp/init-data-auth.mjs';

test('verifyTelegramInitData validates HMAC-SHA256 signature and auth_date', () => {
  const botToken = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';
  const nowSec = 1765800000;
  const user = { id: 777001, username: 'olena_k', first_name: 'Олена' };

  const validInitData = signTelegramInitData(
    {
      query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
      user,
      auth_date: nowSec - 120,
    },
    botToken
  );

  const ok = verifyTelegramInitData(validInitData, botToken, { maxAgeSeconds: 3600, nowSec });
  assert.equal(ok.ok, true);
  assert.equal(ok.user.id, 777001);
  assert.equal(ok.user.username, 'olena_k');

  // Tampered hash
  const tampered = validInitData.replace(/hash=([0-9a-f]{4})/, 'hash=dead');
  const badSig = verifyTelegramInitData(tampered, botToken, { maxAgeSeconds: 3600, nowSec });
  assert.equal(badSig.ok, false);

  // Wrong bot token
  const wrongToken = verifyTelegramInitData(validInitData, '999999:wrong_token', { maxAgeSeconds: 3600, nowSec });
  assert.equal(wrongToken.ok, false);

  // Expired auth_date
  const expired = verifyTelegramInitData(validInitData, botToken, { maxAgeSeconds: 60, nowSec });
  assert.equal(expired.ok, false);
});
