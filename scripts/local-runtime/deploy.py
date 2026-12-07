#!/usr/bin/env python3
"""Штатная локальная установка одного backend с сохранением существующего интерфейса."""
import argparse
import atexit
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request

parser = argparse.ArgumentParser()
parser.add_argument('action', choices=['prepare', 'activate', 'guards'])
parser.add_argument('--frontend', required=True, type=Path)
args = parser.parse_args()
backend = Path(__file__).resolve().parents[2]
frontend = args.frontend.resolve()
state = Path.home() / '.local/state/openwritter/unified'
state.mkdir(parents=True, exist_ok=True, mode=0o700)
units = Path.home() / '.config/systemd/user'
node = Path.home() / '.local/node/bin/node'
original = Path.home() / '.local/state/openwritter/chapter-audio-photo-tm-0jrob/runtime/vite-runtime.mjs'
frontend_cwd = Path.home() / '.local/state/openwritter/cartographer-local-edge-recovery-final.Hz6Srf/runtime'
frontend_root = Path.home() / '.local/state/openwritter/security-review/frontend'
frontend_unit = 'openwritter-dev-blog-frontend.service'
backend_unit = 'openwritter-unified-backend.service'


def command(argv, **kwargs):
    return subprocess.check_output([str(x) for x in argv], text=True, **kwargs).strip()


def source(repo):
    if command(['git', 'status', '--porcelain', '--untracked-files=no'], cwd=repo):
        raise RuntimeError('LOCAL_RUNTIME_UNCOMMITTED_SOURCE')
    return command(['git', 'rev-parse', 'HEAD'], cwd=repo)


def get(url):
    with urllib.request.urlopen(url, timeout=5) as response:
        return json.load(response)


def ready(url, expected):
    for _ in range(40):
        try:
            data = get(url)
            if data.get('source') == expected:
                return data
        except (OSError, ValueError):
            pass
        time.sleep(0.5)
    raise RuntimeError('LOCAL_RUNTIME_READINESS_FAILED')


def backend_service(release, sha, background):
    return f'''[Unit]
Description=OpenWritter: единый локальный backend
After=network.target
[Service]
Type=simple
WorkingDirectory={release / 'backend'}
ExecStart={node} --max-old-space-size=512 --env-file={state / 'runtime.env'} dist/localServer.js
Environment=OW_RUNTIME_SOURCE={sha}
Environment=OW_LOCAL_BACKGROUND={str(background).lower()}
Restart=on-failure
RestartSec=2
TimeoutStopSec=45
MemoryMax=1G
MemorySwapMax=256M
UMask=0077
[Install]
WantedBy=default.target
'''


def memory_snapshot(names):
    result = []
    for name in names:
        values = dict(line.split('=', 1) for line in command(['systemctl', '--user', 'show', name,
                      '-p', 'MainPID', '-p', 'ControlGroup']).splitlines())
        group = values.get('ControlGroup', '')
        pss, swap = 0, 0
        if group:
            for pid in (Path('/sys/fs/cgroup') / group.lstrip('/') / 'cgroup.procs').read_text().split():
                try:
                    lines = (Path('/proc') / pid / 'smaps_rollup').read_text().splitlines()
                    fields = {line.split(':', 1)[0]: int(line.split()[1]) for line in lines[1:] if ':' in line}
                    pss += fields.get('Pss', 0) * 1024
                    swap += fields.get('SwapPss', 0) * 1024
                except (FileNotFoundError, ProcessLookupError):
                    continue
        result.append({'unit': name, 'pid': int(values.get('MainPID', 0)), 'pssBytes': pss, 'swapPssBytes': swap})
    return {'at': time.time(), 'instances': result, 'pssBytes': sum(row['pssBytes'] for row in result)}


def rollback(backup, manifest):
    print('LOCAL_RUNTIME_ROLLBACK_STARTED', flush=True)
    subprocess.run(['systemctl', '--user', 'stop', frontend_unit, backend_unit, 'openwritter-runtime-guard.timer'], check=False)
    shutil.copy2(backup / frontend_unit, units / frontend_unit)
    dropins = units / (frontend_unit + '.d')
    if dropins.exists():
        dropins.rename(backup / 'interrupted-dropins')
    saved = backup / 'active-dropins'
    if saved.exists():
        saved.rename(dropins)
    elif (backup / dropins.name).exists():
        shutil.copytree(backup / dropins.name, dropins)
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', '--user', 'disable', backend_unit, 'openwritter-runtime-guard.timer'], check=False)
    if manifest['legacyEnabled']:
        subprocess.run(['systemctl', '--user', 'enable', *manifest['legacyEnabled']], check=True)
    subprocess.run(['systemctl', '--user', 'start', *manifest['legacyUnits']], check=True)
    subprocess.run(['systemctl', '--user', 'start', frontend_unit], check=True)
    print('LOCAL_RUNTIME_ROLLBACK_COMPLETE', flush=True)


with (state / 'deploy.lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if args.action == 'prepare':
        sha, web_sha = source(backend), source(frontend)
        release = state / 'releases' / (sha + '-' + web_sha[:12])
        if release.exists():
            raise RuntimeError('LOCAL_RUNTIME_RELEASE_ALREADY_EXISTS')
        (release / 'backend').mkdir(parents=True)
        shutil.copytree(backend / 'dist', release / 'backend/dist')
        shutil.copytree(backend / 'scripts', release / 'backend/scripts')
        shutil.copy2(backend / 'package.json', release / 'backend/package.json')
        (release / 'backend/node_modules').symlink_to(backend / 'node_modules', target_is_directory=True)
        shutil.copytree(frontend / 'scripts/local-runtime', release / 'frontend/scripts/local-runtime')
        shutil.copy2(Path.home() / '.local/state/openwritter/consolidated-tm-cyq91/runtime.env', state / 'runtime.env')
        (state / 'runtime.env').chmod(0o600)
        generated = original.with_name('vite-runtime-unified-' + sha[:12] + '.mjs')
        rendered = json.loads(command([node, release / 'frontend/scripts/local-runtime/prepare.mjs', original, '8188', generated]))
        actual = json.loads(command(['systemctl', '--user', 'list-units', '--type=service', '--state=running',
                                     '--output=json', '--no-pager', 'openwritter*']))
        legacy = [x['unit'] for x in actual if x['unit'] != frontend_unit
                  and 'unified' not in x['unit'] and 'guard' not in x['unit']]
        enabled = command(['systemctl', '--user', 'list-unit-files', '--state=enabled', '--no-legend', 'openwritter*.service'])
        manifest = {'source': sha, 'frontendSource': web_sha, 'release': str(release),
                    'generated': str(generated), 'rendered': rendered, 'legacyUnits': legacy,
                    'legacyEnabled': [line.split()[0] for line in enabled.splitlines() if line.split()[0] in legacy],
                    'previousExecStart': command(['systemctl', '--user', 'show', frontend_unit, '-p', 'ExecStart', '--value'])}
        (state / 'candidate.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
        (units / backend_unit).write_text(backend_service(release, sha, False))
        subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
        subprocess.run(['systemctl', '--user', 'start', backend_unit], check=True)
        ready('http://127.0.0.1:8188/api/local-runtime', sha)
        print(json.dumps({'prepared': sha, 'legacyBackends': len(legacy), 'release': str(release)}))
    elif args.action == 'guards':
        manifest = json.loads((state / 'installed.json').read_text())
        path = units / frontend_unit
        content = path.read_text()
        if backend_unit not in content or manifest['generated'] not in content:
            raise RuntimeError('LOCAL_RUNTIME_FRONTEND_BINDING_CHANGED')
        wants = 'Wants=openwritter-runtime-guard.timer openwritter-payments-guard.timer\n'
        if wants not in content:
            path.write_text(content.replace('[Unit]\n', '[Unit]\n' + wants, 1))
        timer = units / 'openwritter-runtime-guard.timer'
        content = timer.read_text().replace('OnBootSec=60', 'OnActiveSec=60')
        if 'PartOf=' + frontend_unit not in content:
            content = content.replace('[Unit]\n', '[Unit]\nPartOf=' + frontend_unit + '\n', 1)
        timer.write_text(content)
        subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
        subprocess.run(['systemctl', '--user', 'start', 'openwritter-payments-guard.service', 'openwritter-runtime-guard.service'], check=True)
        subprocess.run(['systemctl', '--user', 'start', 'openwritter-payments-guard.timer', 'openwritter-runtime-guard.timer'], check=True)
        (state / 'guard-install.json').write_text(json.dumps({'operationalSource': source(backend),
            'backendSource': manifest['source'], 'installedAt': time.time()}, indent=2))
        print('LOCAL_RUNTIME_AUTOSTART_GUARDS_READY')
    else:
        manifest = json.loads((state / 'candidate.json').read_text())
        sha, release = manifest['source'], Path(manifest['release'])
        if hashlib.sha256(original.read_bytes()).hexdigest() != manifest['rendered']['originalSha256']:
            raise RuntimeError('LOCAL_FRONTEND_CHANGED_SINCE_PREPARE')
        if command(['systemctl', '--user', 'show', frontend_unit, '-p', 'ExecStart', '--value']) != manifest['previousExecStart']:
            raise RuntimeError('LOCAL_FRONTEND_UNIT_CHANGED_SINCE_PREPARE')
        ready('http://127.0.0.1:8188/api/local-runtime', sha)
        with (state / 'job-readiness.log').open('w') as stream:
            subprocess.run([node, '--env-file=' + str(state / 'runtime.env'),
                            release / 'backend/scripts/local-runtime/jobReadiness.mjs'],
                           cwd=release / 'backend', stdout=stream, stderr=stream, check=True)
        before = memory_snapshot([*manifest['legacyUnits'], frontend_unit])
        (state / 'before.json').write_text(json.dumps(before, ensure_ascii=False, indent=2))
        backup = state / 'backups' / sha
        backup.mkdir(parents=True, mode=0o700)
        shutil.copy2(units / frontend_unit, backup / frontend_unit)
        old_dropins = units / (frontend_unit + '.d')
        if old_dropins.exists():
            shutil.copytree(old_dropins, backup / old_dropins.name)
        (backup / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
        recover = lambda: rollback(backup, manifest)
        atexit.register(recover)
        subprocess.run(['systemctl', '--user', 'stop', frontend_unit], check=True)
        subprocess.run(['systemctl', '--user', 'stop', *manifest['legacyUnits']], check=True)
        if manifest['legacyEnabled']:
            subprocess.run(['systemctl', '--user', 'disable', *manifest['legacyEnabled']], check=True)
        if old_dropins.exists():
            old_dropins.rename(backup / 'active-dropins')
        (units / backend_unit).write_text(backend_service(release, sha, True))
        readiness = Path.home() / '.local/state/openwritter/cold-start-proof.uhkihO/check-backend-readiness.mjs'
        (units / frontend_unit).write_text(f'''[Unit]
Description=OpenWritter: локальный интерфейс и единый API
Requires={backend_unit}
After={backend_unit}
Wants=openwritter-runtime-guard.timer openwritter-payments-guard.timer
[Service]
Type=simple
WorkingDirectory={frontend_cwd}
ExecStartPre={node} {readiness} --notify unified=8188
ExecStart={node} {manifest['generated']} 5173 8188 {frontend_root}
Environment=OW_PROXY_RECEIPT={state / 'proxy.json'}
Environment=NODE_OPTIONS=--max-old-space-size=512
Restart=on-failure
RestartSec=2
MemoryMax=1G
UMask=0077
[Install]
WantedBy=default.target
''')
        (units / 'openwritter-runtime-guard.service').write_text(f'''[Unit]
Description=OpenWritter: контроль единственного backend и его памяти
[Service]
Type=oneshot
ExecStart={node} {release / 'backend/scripts/local-runtime/guard.mjs'} --notify
MemoryMax=128M
UMask=0077
''')
        (units / 'openwritter-runtime-guard.timer').write_text('''[Unit]
Description=OpenWritter: периодическая проверка runtime
PartOf=openwritter-dev-blog-frontend.service
[Timer]
OnActiveSec=60
OnUnitActiveSec=60
AccuracySec=5
[Install]
WantedBy=timers.target
''')
        subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
        subprocess.run(['systemctl', '--user', 'enable', backend_unit, frontend_unit, 'openwritter-runtime-guard.timer'], check=True)
        subprocess.run(['systemctl', '--user', 'restart', backend_unit], check=True)
        ready('http://127.0.0.1:8188/api/local-runtime', sha)
        subprocess.run(['systemctl', '--user', 'start', frontend_unit], check=True)
        runtime = ready('http://127.0.0.1:5173/api/local-runtime', sha)
        current = state / 'current'
        temporary = state / 'current.tmp'
        temporary.symlink_to(release)
        os.replace(temporary, current)
        (state / 'installed.json').write_text(json.dumps({**manifest, 'runtime': runtime, 'installedAt': time.time()}, ensure_ascii=False, indent=2))
        atexit.unregister(recover)
        print(json.dumps({'installed': sha, 'pid': runtime['pid'], 'routes': len(runtime['routes'])}))
