"""Build the allow-listed Windows handoff package."""
import argparse
from hashlib import file_digest
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
dist = root / 'dist'
client = root / 'clients' / 'windows'
parser = argparse.ArgumentParser()
parser.add_argument('--desktop', action='store_true')
args = parser.parse_args()
if args.desktop:
    prefix = 'Saya-Desktop'
    files = [client / name for name in ('Saya.bat', 'Open-Saya.ps1', 'Import-SayaVoice.bat', 'Import-SayaVoice.ps1', 'DESKTOP.md')]
else:
    prefix = 'Saya-PC'
    sample = root.parent / '.saya-tools' / 'backup-media-check-2026-11-18.tar.gz'
    files = [client / name for name in (
        'Use-Saya.ps1', 'Open-Saya.ps1', 'Start-SayaNotifications.ps1', 'Test-SayaBackup.ps1', 'README.md',
    )] + [sample]
    with sample.open('rb') as handle:
        if file_digest(handle, 'sha256').hexdigest() != '276d070fbe488025514fd9705cee6c1735cb2f3a456013c360fde5f8c128700e':
            raise SystemExit('Unexpected synthetic backup archive')
dist.mkdir(exist_ok=True)
archive = dist / f'{prefix}-2026-11-19.zip'
staged = archive.with_suffix('.tmp')
with ZipFile(staged, 'w', compression=ZIP_DEFLATED) as package:
    for source in files:
        package.write(source, f'{prefix}/{source.name}')
with ZipFile(staged) as package:
    if package.testzip() is not None or set(package.namelist()) != {f'{prefix}/{path.name}' for path in files}:
        raise SystemExit('Windows archive failed validation')
staged.replace(archive)
with archive.open('rb') as handle:
    checksum = file_digest(handle, 'sha256').hexdigest()
archive.with_suffix('.zip.sha256').write_text(f'{checksum}  {archive.name}\n', encoding='ascii')
print(archive)
print(checksum)
