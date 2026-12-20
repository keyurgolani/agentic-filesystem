// Content protection: names that are listed but never previewed, thumbnailed or read for a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NAS_ROOTS ??= '/srv/nas/media';
const { isSensitivePath } = await import('../src/paths.js');

test('secrets, keys, password exports and recovery codes are refused', () => {
  for (const p of [
    '/srv/nas/media/backup/Backup/Chrome Passwords.csv',
    '/srv/nas/media/backup/Backup/Recovery Codes',
    '/srv/nas/media/backup/Backup/Recovery Codes/github-recovery-codes.txt',
    '/srv/nas/media/backup/x/backup-codes.txt',
    '/srv/nas/media/backup/x/2FA codes.pdf',
    '/srv/nas/media/x/.env',
    '/srv/nas/media/x/claude.env',
    '/srv/nas/media/x/id_ed25519',
    '/srv/nas/media/x/vault.kdbx',
    '/srv/nas/media/x/agent.token',
    '/srv/nas/media/x/app.db',
    '/srv/nas/media/x/photos.sqlite',
    '/srv/nas/media/x/.ssh/config',
    '/srv/nas/media/x/api_key.txt',
  ])
    assert.equal(isSensitivePath(p), true, p);
});

test('ordinary files and media with scary words in the title are allowed', () => {
  for (const p of ['/srv/nas/media/x/IMG_1.JPG', '/srv/nas/media/x/report.pdf', '/srv/nas/media/movies/The Secret Life of Pets (2016).mkv', '/srv/nas/media/x/notes.md'])
    assert.equal(isSensitivePath(p), false, p);
});
