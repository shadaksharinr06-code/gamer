import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
} from '../lib/auth-crypto';
import {
  registerUser,
  authenticateUser,
  listUsersAndActivity,
  updateUserByAdmin,
  deleteUserByAdmin,
  recordUploadActivity,
  resetAuthCacheForTests,
} from '../lib/auth-store';

export async function runAuthTests() {
  process.env.AUTH_DB_USE_TMP = '1';
  const tmpDbPath = path.join(os.tmpdir(), 'docudual_auth_db.json');
  if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath);
  resetAuthCacheForTests();

  try {
    console.log('1. Testing scrypt password hashing & HMAC session tokens...');
    const hashed = hashPassword('SecretPass123!');
    assert.equal(verifyPassword('SecretPass123!', hashed), true);
    assert.equal(verifyPassword('WrongPass', hashed), false);

    const token = signSessionToken({
      userId: 'usr_1',
      email: 'alice@example.com',
      name: 'Alice',
      role: 'user',
    });
    const verified = verifySessionToken(token);
    assert.ok(verified);
    assert.equal(verified!.email, 'alice@example.com');
    assert.equal(verified!.role, 'user');
    assert.equal(verifySessionToken(token + 'tampered'), null);

    console.log('2. Testing user registration, duplicate email rejection, and login...');
    const regUser = await registerUser({
      name: 'Alice Tester',
      email: 'Alice@Example.com',
      password: 'Password123',
    });
    assert.equal(regUser.email, 'alice@example.com');
    assert.equal(regUser.role, 'user');
    assert.equal((regUser as any).passwordHash, undefined, 'PublicUser must not expose passwordHash');

    await assert.rejects(
      () =>
        registerUser({
          name: 'Duplicate',
          email: 'alice@example.com',
          password: 'Password123',
        }),
      /already exists/
    );

    await assert.rejects(
      () => authenticateUser({ email: 'alice@example.com', password: 'BadPassword' }),
      /Invalid email or password/
    );

    const loggedInUser = await authenticateUser({
      email: 'alice@example.com',
      password: 'Password123',
    });
    assert.equal(loggedInUser.loginCount, 2);

    console.log('3. Testing upload logging, admin login, user listing, disable & delete...');
    await recordUploadActivity({
      userId: loggedInUser.id,
      userEmail: loggedInUser.email,
      userName: loggedInUser.name,
      filename: 'sales.xlsx',
      fileType: 'xlsx',
    });

    const adminUser = await authenticateUser({
      email: process.env.ADMIN_EMAIL || 'admin@docudual.ai',
      password: process.env.ADMIN_PASSWORD || 'Admin@12345',
    });
    assert.equal(adminUser.role, 'admin');

    const adminView = await listUsersAndActivity();
    assert.ok(adminView.users.some((u) => u.email === 'alice@example.com' && u.uploadCount === 1));
    assert.ok(adminView.users.some((u) => u.role === 'admin'));
    assert.ok(
      adminView.activityLogs.some(
        (l) => l.action === 'upload' && l.details?.includes('sales.xlsx')
      )
    );

    // Admin disables user -> user can no longer sign in
    const disabled = await updateUserByAdmin(adminUser.id, loggedInUser.id, {
      status: 'disabled',
    });
    assert.equal(disabled.status, 'disabled');
    await assert.rejects(
      () => authenticateUser({ email: 'alice@example.com', password: 'Password123' }),
      /disabled/
    );

    // Admin cannot delete primary admin
    await assert.rejects(
      () => deleteUserByAdmin(adminUser.id, adminUser.id),
      /Cannot delete/
    );

    // Admin deletes regular user cleanly
    const deleted = await deleteUserByAdmin(adminUser.id, loggedInUser.id);
    assert.equal(deleted, true);

    console.log('ALL AUTH & ADMIN TESTS PASSED!');
  } finally {
    if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath);
    resetAuthCacheForTests();
    delete process.env.AUTH_DB_USE_TMP;
  }
}
