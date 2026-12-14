"""Exercise real tar members with changed Cellar revisions and missing libraries."""
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

sys.dont_write_bytecode = True
root = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(root / 'scripts/build'), str(root / 'scripts/release')]
from archive_records import digest, members
from compact_extensions import compact

with tempfile.TemporaryDirectory() as tmp:
    output = Path(tmp)
    kegs = ['icu4c@79', 'openssl@4', 'lz4', 'xz', 'cyrus-sasl']
    metadata = dict(schema=1, name='mongodb', php_version='8.7', architecture='arm64', build='release',
                    thread_safety='nts', php_api='20261113', modules=['mongodb'], inputs_sha256='a' * 64,
                    environment={'SASL_PATH': ['kegs/cyrus-sasl/1/lib']}, relocations=[],
                    dependencies=[{'name': k, 'versions': ['1']} for k in kegs])
    raw = output / 'input.tar'
    source = output / 'input.tar.zst'
    files = {'metadata.json': json.dumps(metadata).encode(), 'modules/mongodb.so': b'signed module bytes'}
    for keg in kegs:
        for name in ['INSTALL_RECEIPT.json', 'LICENSE', 'lib/runtime.dylib']:
            files[f'kegs/{keg}/1/{name}'] = (keg + name).encode()
    with tarfile.open(raw, 'w') as tar:
        for name, data in files.items():
            item = tarfile.TarInfo(name)
            item.size = len(data)
            tar.addfile(item, io.BytesIO(data))
    subprocess.run(['zstd', '-q', raw, '-o', source], check=True)
    sha = digest(source)
    entry = dict(metadata, file=f'mongodb-8.7-release-nts-arm64-{sha}.tar.zst', sha256=sha, bytes=source.stat().st_size)
    packages = {f'{k}/1' for k in kegs if k != 'xz'} | {'xz/2'}
    paths = {f'Cellar/{k}/lib/runtime.dylib' for k in packages if k != 'lz4/1'}
    result = compact(source, entry, (packages, paths), output)
    archive = output / result['file']
    assert digest(archive) == result['sha256']
    payload = {m.name: data.read() for m, data in members(archive)}
    info = json.loads(payload['metadata.json'])
    assert info['php_kegs'] == ['openssl@4/1']
    assert [d['name'] for d in info['dependencies']] == ['lz4', 'xz', 'cyrus-sasl']
    assert payload['modules/mongodb.so'] == files['modules/mongodb.so']
    for keg in kegs[:2]:
        assert not any(name.startswith('kegs/' + keg + '/') for name in payload)
        assert payload[f'licenses/php-kegs/{keg}/1/LICENSE'] == files[f'kegs/{keg}/1/LICENSE']
    for keg in kegs[2:]:
        assert payload[f'kegs/{keg}/1/lib/runtime.dylib'] == files[f'kegs/{keg}/1/lib/runtime.dylib']
    assert compact(source, entry, (set(), set()), output) is None
    entry['sha256'] = '0' * 64
    try:
        compact(source, entry, (packages, paths), output)
    except ValueError as error:
        assert 'checksum' in str(error)
    else:
        raise AssertionError('accepted changed extension payload')
