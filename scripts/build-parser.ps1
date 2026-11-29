$ErrorActionPreference = 'Stop'
python -m PyInstaller --noconfirm --onedir --console --name schedule-parser --distpath build --workpath build/freeze-work --specpath build --collect-all pymupdf --copy-metadata pymupdf parser/schedule.py
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
