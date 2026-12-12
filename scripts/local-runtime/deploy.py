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
parser.add_argument('action', choices=['prepare', 'activate'])
parser.add_argument('--frontend', required=True, type=Path)
parser.add_argument('--runtime', type=Path)
args = parser.parse_args()
backend = Path(__file__).resolve().parents[2]
frontend = args.frontend.resolve()
state = Path.home() / '.local/state/openwritter/unified'
state.mkdir(parents=True, exist_ok=True, mode=0o700)
units = Path.home() / '.config/systemd/user'
node = Path.home() / '.local/node/bin/node'
original = args.runtime.resolve() if args.runtime else Path.home() / '.local/state/openwritter/chapter-audio-photo-tm-0jrob/runtime/vite-runtime.mjs'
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
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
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
    if manifest.get('previousInstalled'):
        subprocess.run(['systemctl','--user','stop',frontend_unit,backend_unit,'openwritter-runtime-guard.timer'],check=False)
        for name in [frontend_unit,backend_unit,'openwritter-runtime-guard.service']:
            if (backup/name).exists():shutil.copy2(backup/name,units/name)
        old_dropins=backup/(frontend_unit+'.d')
        live_dropins=units/(frontend_unit+'.d')
        if old_dropins.exists() and not live_dropins.exists():shutil.copytree(old_dropins,live_dropins)
        (state/'installed.json').write_text(json.dumps(manifest['previousInstalled'],ensure_ascii=False,indent=2))
        current=state/'current';temporary=state/'rollback.tmp'
        temporary.unlink(missing_ok=True);temporary.symlink_to(manifest['previousInstalled']['release']);os.replace(temporary,current)
        subprocess.run(['systemctl','--user','daemon-reload'],check=True)
        subprocess.run(['systemctl','--user','start',backend_unit],check=True)
        ready('http://127.0.0.1:8188/api/local-runtime',manifest['previousInstalled']['source'])
        subprocess.run(['systemctl','--user','start',frontend_unit,'openwritter-runtime-guard.timer'],check=True)
        print('LOCAL_RUNTIME_ROLLBACK_COMPLETE',flush=True)
        return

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
        command([node, backend / 'scripts/local-runtime/runtimeAssets.mjs', 'stage', backend, release / 'backend'])
        shutil.copy2(backend / 'package.json', release / 'backend/package.json')
        (release / 'backend/node_modules').symlink_to(backend / 'node_modules', target_is_directory=True)
        shutil.copytree(frontend / 'scripts/local-runtime', release / 'frontend/scripts/local-runtime')
        if not (state/'runtime.env').exists():
            shutil.copy2(Path.home() / '.local/state/openwritter/consolidated-tm-cyq91/runtime.env', state / 'runtime.env')
        (state / 'runtime.env').chmod(0o600)
        generated = original.with_name('vite-runtime-unified-' + sha[:12] + '.mjs')
        rendered = json.loads(command([node, release / 'frontend/scripts/local-runtime/prepare.mjs', original, '8188', generated]))
        actual = json.loads(command(['systemctl', '--user', 'list-units', '--type=service', '--state=running',
                                     '--output=json', '--no-pager', 'openwritter*']))
        legacy = [x['unit'] for x in actual if x['unit'] != frontend_unit
                  and 'unified' not in x['unit'] and 'guard' not in x['unit']]
        enabled = command(['systemctl', '--user', 'list-unit-files', '--state=enabled', '--no-legend', 'openwritter*.service'])
        previous=json.loads((state/'installed.json').read_text()) if (state/'installed.json').exists() else None
        manifest = {'previousInstalled':previous,'source': sha, 'frontendSource': web_sha, 'release': str(release),
                    'generated': str(generated), 'rendered': rendered, 'legacyUnits': legacy,
                    'legacyEnabled': [line.split()[0] for line in enabled.splitlines() if line.split()[0] in legacy],
                    'previousExecStart': command(['systemctl', '--user', 'show', frontend_unit, '-p', 'ExecStart', '--value'])}
        (state / 'candidate.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
        if not previous:
            (units / backend_unit).write_text(backend_service(release, sha, False))
            subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
            subprocess.run(['systemctl', '--user', 'start', backend_unit], check=True)
            ready('http://127.0.0.1:8188/api/local-runtime', sha)
        print(json.dumps({'prepared': sha, 'legacyBackends': len(legacy), 'release': str(release)}))
    else:
        manifest = json.loads((state / 'candidate.json').read_text())
        sha, release = manifest['source'], Path(manifest['release'])
        if hashlib.sha256(original.read_bytes()).hexdigest() != manifest['rendered']['originalSha256']:
            raise RuntimeError('LOCAL_FRONTEND_CHANGED_SINCE_PREPARE')
        if command(['systemctl', '--user', 'show', frontend_unit, '-p', 'ExecStart', '--value']) != manifest['previousExecStart']:
            raise RuntimeError('LOCAL_FRONTEND_UNIT_CHANGED_SINCE_PREPARE')
        command([node, backend / 'scripts/local-runtime/runtimeAssets.mjs', 'check', release / 'backend'])
        ready('http://127.0.0.1:8188/api/local-runtime', (manifest.get('previousInstalled') or manifest)['source'])
        with (state / 'job-readiness.log').open('w') as stream:
            subprocess.run([node, '--env-file=' + str(state / 'runtime.env'),
                            release / 'backend/scripts/local-runtime/jobReadiness.mjs'],
                           cwd=release / 'backend', stdout=stream, stderr=stream, check=True)
        before = memory_snapshot([*manifest['legacyUnits'], frontend_unit])
        (state / 'before.json').write_text(json.dumps(before, ensure_ascii=False, indent=2))
        backup = state / 'backups' / (sha + '-' + manifest['frontendSource'][:12])
        backup.mkdir(parents=True, mode=0o700)
        shutil.copy2(units / frontend_unit, backup / frontend_unit)
        if manifest.get('previousInstalled'):
            for name in [backend_unit,'openwritter-runtime-guard.service']:
                shutil.copy2(units/name,backup/name)
        old_dropins = units / (frontend_unit + '.d')
        if old_dropins.exists():
            shutil.copytree(old_dropins, backup / old_dropins.name)
        (backup / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
        recover = lambda: rollback(backup, manifest)
        atexit.register(recover)
        subprocess.run(['systemctl', '--user', 'stop', 'openwritter-runtime-guard.timer'], check=True)
        subprocess.run(['systemctl', '--user', 'stop', frontend_unit], check=True)
        if manifest['legacyUnits']:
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
[Timer]
OnBootSec=60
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
        subprocess.run(['systemctl','--user','start','openwritter-runtime-guard.timer'],check=True)
        atexit.unregister(recover)
        print(json.dumps({'installed': sha, 'pid': runtime['pid'], 'routes': len(runtime['routes'])}))
