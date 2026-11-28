import json
import os
import re
from pathlib import Path
from zipfile import ZipFile

root = Path(__file__).resolve().parent.parent
manifest = json.loads((root / 'package.json').read_text())
version = manifest['version']
if not re.fullmatch(r'\d+\.\d+\.\d+', version):
    raise ValueError('Release version must be a stable major.minor.patch version')
package = Path('releases') / f"{manifest['name']}-{version}.vsix"
with ZipFile(root / package) as archive:
    bundled = json.loads(archive.read('extension/package.json'))
    for field in ['name', 'displayName', 'publisher', 'version']:
        if bundled[field] != manifest[field]:
            raise ValueError(f'VSIX {field} differs from package.json')
    for folder in ['src', 'syntaxes', 'snippets', 'icons']:
        for source in (root / folder).rglob('*'):
            if source.is_file() and archive.read('extension/' + source.relative_to(root).as_posix()) != source.read_bytes():
                raise ValueError(f'Stale VSIX content: {source.relative_to(root)}')
    if archive.read('extension/language-configuration.json') != (root / 'language-configuration.json').read_bytes():
        raise ValueError('Stale language configuration in VSIX')
    if any(name.startswith(('extension/releases/', 'extension/dist/')) for name in archive.namelist()):
        raise ValueError('VSIX must not contain build artifacts')
print(f'Validated {package}')
if os.environ.get('GITHUB_OUTPUT'):
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        output.write(f'package={package.as_posix()}\ntag=v{version}\n')
