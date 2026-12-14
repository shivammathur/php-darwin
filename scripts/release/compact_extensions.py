"""Remove only runtime kegs supplied by a verified PHP archive, on Linux."""
import hashlib
import json
from pathlib import Path
import posixpath
import re
import subprocess
import tarfile
import tempfile

from archive_records import digest, members, record, verify_payload
from archive_frames import ROOT, compress, member_bytes

LEGAL = re.compile(json.loads((ROOT / 'conf/archive-policy.json').read_text())['preserve_pattern'], re.I)
IDENTITY = ('name', 'php_version', 'build', 'thread_safety', 'architecture')
KEG = re.compile(r'[a-zA-Z0-9@+_.-]+/[a-zA-Z0-9+_.-]+')


def inventory(php, asset):
    paths = set()
    metadata = None
    for member, stream in members(php):
        paths.add(member.name)
        if member.name == 'var/php-darwin/' + asset['name'].replace('.tar.zst', '.json'):
            metadata = json.load(stream)
    if not metadata or any(metadata[k] != asset[k] for k in IDENTITY[2:]):
        raise ValueError('PHP inventory identity mismatch')
    kegs = {item['opt_target'].removeprefix('../Cellar/') for item in metadata['packages']}
    return {k for k in kegs if f'Cellar/{k}/INSTALL_RECEIPT.json' in paths}, paths


def selection(entry, packages, paths, rows):
    # Exact Cellar revisions only. A private module or resource tree can
    # require files that the PHP producer intentionally pruned.
    candidates = set()
    for dep in entry['dependencies']:
        if not dep['versions']:
            raise ValueError('Missing extension dependency revision')
        if len(dep['versions']) != 1:
            continue
        keg = dep['name'] + '/' + dep['versions'][0]
        if keg in packages and KEG.fullmatch(keg) and f'kegs/{keg}/INSTALL_RECEIPT.json' in rows:
            candidates.add(keg)
    for name in rows:
        if name.startswith('kegs/') and name.endswith(('.so', '.dylib')) and 'Cellar/' + name[5:] not in paths:
            candidates.discard('/'.join(name.split('/')[1:3]))
    protected = entry['relocations'] + [p for values in entry['environment'].values() for p in values]
    for name, item in rows.items():
        if item.issym():
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), item.linkname))
            if target.split('/')[:3] != name.split('/')[:3]:
                protected.append(target)
    for name in protected:
        if name.startswith('kegs/'):
            candidates.discard('/'.join(name.split('/')[1:3]))
    return candidates


def compact(source, entry, php, output):
    if source.stat().st_size != entry['bytes'] or digest(source) != entry['sha256']:
        raise ValueError('Extension input checksum/size mismatch')
    key = '-'.join(entry[k] for k in IDENTITY)
    if entry['file'] != f"{key}-{entry['sha256']}.tar.zst" or '/' in key:
        raise ValueError('Invalid extension identity')
    with tempfile.TemporaryDirectory(dir=output) as temporary:
        raw = Path(temporary) / 'payload.tar'
        subprocess.run(['zstd', '-qd', source, '-o', raw], check=True)
        with tarfile.open(raw, 'r:') as archive:
            rows = {}
            for item in archive:
                if (item.name in rows or item.issparse() or not (item.isdir() or item.isfile() or item.issym())
                        or any(p in ('', '.', '..') for p in item.name.split('/'))):
                    raise ValueError(f'Unsupported extension member: {item.name}')
                rows[item.name] = item
            removed = selection(entry, *php, rows)
            if not removed:
                return None
            metadata = json.load(archive.extractfile('metadata.json'))
            for field in (*IDENTITY, 'dependencies', 'environment', 'relocations', 'inputs_sha256', 'modules', 'php_api'):
                if metadata[field] != entry[field]:
                    raise ValueError(f'Extension metadata mismatch: {field}')
            shared = removed.copy()
            omitted = {'metadata.json'}
            spans, expected, notices = [], {}, b''
            uses_icu = False
            racks = {'kegs/' + keg.split('/')[0] for keg in removed}
            for name, item in rows.items():
                if name in racks and item.isdir():
                    omitted.add(name)
                    continue
                if name == 'metadata.json':
                    continue
                data = archive.extractfile(item).read() if item.isfile() else None
                if name.startswith('kegs/') and '/'.join(name.split('/')[1:3]) in removed:
                    omitted.add(name)
                    if data is not None and LEGAL.search(name):
                        notice = 'licenses/php-' + name
                        if notice in rows:
                            raise ValueError('Conflicting license path')
                        notices += member_bytes(notice, data, item.mode, int(item.mtime))
                        expected[notice] = hashlib.sha256(data).hexdigest()
                    continue
                if data and re.search(b'libicu|icu4c', data, re.I):
                    uses_icu = True
                spans.append((item.offset, item.offset_data - item.offset + (item.size + 511) // 512 * 512))
            if entry['name'] == 'mongodb' and not uses_icu:
                shared = {k for k in shared if k.split('@')[0] != 'icu4c'}
            metadata['php_kegs'] = sorted(shared)
            metadata['dependencies'] = [dep for dep in entry['dependencies']
                                        if dep['name'] + '/' + dep['versions'][0] not in removed]
            metadata['release'] = 'extensions-' + entry['php_version']
            encoded = (json.dumps(metadata, indent=2) + '\n').encode()
            expected['metadata.json'] = hashlib.sha256(encoded).hexdigest()
            headers = member_bytes('metadata.json', encoded, 0o644, int(rows['metadata.json'].mtime)) + notices
        result = Path(temporary) / 'compact.tar.zst'
        with raw.open('rb') as stream:
            compress(stream, spans, result, True, headers)
        def records(file):
            return {m.name: record(m, stream.read() if stream else None) for m, stream in members(file)}
        before, after = records(source), records(result)
        if set(after) != (set(before) - omitted) | set(expected) or any(after[n]['sha256'] != d for n, d in expected.items()):
            raise ValueError('Unexpected compact pack contents')
        verify_payload(before, after, omitted | set(expected))
        sha = digest(result)
        file = f'{key}-{sha}.tar.zst'
        result.rename(output / file)
        descriptor = dict(file=file, sha256=sha, bytes=(output / file).stat().st_size, release=metadata['release'])
        print(f"{key}: {entry['bytes']} -> {descriptor['bytes']} bytes, removed {sorted(removed)}", flush=True)
        return descriptor
