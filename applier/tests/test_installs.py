"""Installs from the app: the host applier service runs the installer container only for a request an admin
approved (state approved, with a consent), with an argument list (no shell), and reports a run that ended
before the installer could report itself."""
import io
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from afs_apply import installs  # noqa: E402


class Cfg:
    def __init__(self, home, host_root=''):
        self.home, self.host_root = home, host_root


class FakeApi:
    def __init__(self, state='approved', consented=True, entry='ffmpeg'):
        self.row = {'id': 7, 'kind': 'tool', 'entry_id': entry, 'state': state, 'consented': consented}
        self.results = []

    def install(self, install_id):
        return dict(self.row, id=install_id)

    def install_result(self, install_id, ok, error=None, exit_code=None):
        self.results.append((install_id, ok, error, exit_code))


class FakeProc:
    def __init__(self, code, out):
        self.code, self.stdout = code, io.StringIO(out)

    def wait(self, timeout=None):
        return self.code

    def kill(self):
        pass


def popen_with(code, out, calls):
    def popen(argv, **kw):
        calls.append((argv, kw))
        return FakeProc(code, out)
    return popen


class InstallsTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp()
        self.logs = []

    def test_available_needs_docker_and_a_compose_file_on_the_host(self):
        bindir = tempfile.mkdtemp()
        docker = os.path.join(bindir, 'docker')
        with open(docker, 'w') as f:
            f.write('#!/bin/sh\n')
        os.chmod(docker, 0o755)
        env = {'PATH': bindir}
        self.assertFalse(installs.available(Cfg(self.home), env), 'no compose file in AFS_HOME')
        open(os.path.join(self.home, 'docker-compose.yml'), 'w').close()
        self.assertTrue(installs.available(Cfg(self.home), env))
        self.assertFalse(installs.available(Cfg(self.home, host_root='/host'), env), 'never inside the applier container')
        self.assertFalse(installs.available(Cfg(self.home), {**env, 'AFS_APPLIER_INSTALLS': '0'}), 'switched off')
        self.assertFalse(installs.available(Cfg(self.home), {'PATH': tempfile.mkdtemp()}), 'no docker')

    def test_the_command_is_an_argument_list_and_refuses_odd_entry_ids(self):
        self.assertEqual(installs.command('/srv/afs', 'siglip2-base-256'),
                         ['docker', 'compose', '--project-directory', '/srv/afs', 'run', '--rm', '-T', '--no-deps', 'installer', 'run', 'siglip2-base-256'])
        for bad in ('', 'x; rm -rf /', '../x', '-v', 'A B'):
            with self.assertRaises(ValueError):
                installs.command('/srv/afs', bad)
        self.assertEqual(installs.command('/srv/afs', None, remove=True)[-1], 'remove-pending')

    def test_runs_only_an_approved_consented_request(self):
        for api in (FakeApi(state='pending'), FakeApi(state='declined'), FakeApi(consented=False), FakeApi(state='done')):
            calls = []
            r = installs.Runner(Cfg(self.home), api, self.logs.append, popen=popen_with(0, '', calls))
            self.assertEqual(r.run_one(7), 'skipped')
            self.assertEqual(calls, [], 'docker was not run')
            self.assertEqual(api.results, [])

    def test_success_runs_the_installer_in_the_deployment_folder(self):
        api, calls = FakeApi(), []
        r = installs.Runner(Cfg(self.home), api, self.logs.append, popen=popen_with(0, 'installed ffmpeg 8.1\n', calls))
        self.assertEqual(r.run_one(7), 'done')
        argv, kw = calls[0]
        self.assertEqual(argv[-2:], ['run', 'ffmpeg'])
        self.assertEqual(kw['cwd'], self.home)
        self.assertNotIn('shell', kw)
        self.assertEqual(api.results, [(7, True, None, 0)])

    def test_a_failed_run_is_reported_with_its_last_line(self):
        api, calls = FakeApi(), []
        out = 'pulling\nError response from daemon: No such image: agentic-filesystem-worker:local\n'
        r = installs.Runner(Cfg(self.home), api, self.logs.append, popen=popen_with(1, out, calls))
        self.assertEqual(r.run_one(7), 'failed')
        (iid, ok, error, code), = api.results
        self.assertEqual((iid, ok, code), (7, False, 1))
        self.assertIn('No such image', error)

    def test_docker_missing_is_reported(self):
        api = FakeApi()

        def popen(argv, **kw):
            raise FileNotFoundError('docker')
        r = installs.Runner(Cfg(self.home), api, self.logs.append, popen=popen)
        self.assertEqual(r.run_one(7), 'failed')
        self.assertIn('docker is not installed', api.results[0][2])

    def test_removal_needs_a_remove_request(self):
        api, calls = FakeApi(state='remove', consented=False), []
        r = installs.Runner(Cfg(self.home), api, self.logs.append, popen=popen_with(0, '', calls))
        self.assertEqual(r.run_one(7, remove=True), 'done')
        self.assertEqual(calls[0][0][-1], 'remove-pending')
        calls.clear()
        self.assertEqual(installs.Runner(Cfg(self.home), FakeApi(), self.logs.append, popen=popen_with(0, '', calls)).run_one(7, remove=True), 'skipped')
        self.assertEqual(calls, [])


if __name__ == '__main__':
    unittest.main()
