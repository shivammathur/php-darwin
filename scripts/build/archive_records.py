"""Authenticate and compare the original and recompressed tar members."""
import hashlib
import subprocess
import tarfile


def digest(file):
    with open(file, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

def members(archive):
    process = subprocess.Popen(['zstd', '-qdc', str(archive)], stdout=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdout, mode='r|') as stream:
            for member in stream:
                if member.name.startswith('/') or any(p in ('', '.', '..') for p in member.name.rstrip('/').split('/')):
                    raise ValueError(f'Unsafe archive member: {member.name}')
                yield member, stream.extractfile(member) if member.isfile() else None
        # Tar stops at its end marker, before all block padding has necessarily
        # left zstd's pipe. Drain it so zstd can verify the complete frame rather
        # than receiving SIGPIPE when the reader closes early.
        while process.stdout.read(1024 * 1024):
            pass
    finally:
        process.stdout.close()
        status = process.wait()
    if status != 0:
        raise RuntimeError(f'Incomplete input archive (zstd exited {status})')

def record(member, content):
    return {**{name: getattr(member, name) for name in ['size', 'mode', 'uid', 'gid', 'uname', 'gname', 'mtime', 'linkname', 'pax_headers']},
            'type': member.type.hex(), 'sha256': hashlib.sha256(content).hexdigest() if content is not None else None}

def verify_payload(before, after, excluded):
    before = {key: value for key, value in before.items() if key not in excluded}
    after = {key: value for key, value in after.items() if key not in excluded}
    changed = sorted(key for key in before.keys() | after.keys() if before.get(key) != after.get(key))
    if changed:
        raise ValueError(f'Repack changed the runtime payload: {changed[:5]}')
    return len(before)
