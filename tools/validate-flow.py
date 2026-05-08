#!/usr/bin/env python3
import json, sys
from pathlib import Path
root=Path(__file__).resolve().parents[1]
flow=json.loads((root/'flows'/'flows.json').read_text(encoding='utf-8'))
manifest=json.loads((root/'src'/'node-red'/'functions.json').read_text(encoding='utf-8'))
flow_func_ids={n.get('id') for n in flow if n.get('type')=='function'}
manifest_ids={m.get('id') for m in manifest}
missing=flow_func_ids-manifest_ids
extra=manifest_ids-flow_func_ids
if missing or extra:
    print('Function manifest mismatch')
    print('Missing:', sorted(missing))
    print('Extra:', sorted(extra))
    sys.exit(1)
for m in manifest:
    p=root/m['file']
    if not p.exists():
        print(f'Missing extracted function file: {p}')
        sys.exit(1)
print(f'OK: {len(flow)} nodes, {len(flow_func_ids)} function nodes, flow JSON valid')
