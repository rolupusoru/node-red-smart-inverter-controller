#!/usr/bin/env python3
import json, re, hashlib
from pathlib import Path

def slug(s):
    s=(s or 'unnamed').strip().lower()
    s=re.sub(r'[^a-z0-9]+','-',s).strip('-')
    return s or 'unnamed'

root=Path(__file__).resolve().parents[1]
flow_path=root/'flows'/'flows.json'
functions_dir=root/'src'/'node-red'/'functions'
functions_dir.mkdir(parents=True, exist_ok=True)
flow=json.loads(flow_path.read_text(encoding='utf-8'))
counts={}
manifest=[]
for n in flow:
    if n.get('type')!='function':
        continue
    name=n.get('name') or n.get('id')
    base=slug(name)
    counts[base]=counts.get(base,0)+1
    fname=base if counts[base]==1 else f"{base}-{counts[base]}"
    path=functions_dir/f'{fname}.js'
    header=f"// Node-RED function node: {name}
// Node id: {n.get('id')}
// Outputs: {n.get('outputs')}
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

"
    func=n.get('func') or ''
    path.write_text(header+func, encoding='utf-8')
    manifest.append({'id':n.get('id'),'name':name,'file':str(path.relative_to(root)),'outputs':n.get('outputs'),'func_sha256':hashlib.sha256(func.encode()).hexdigest()[:16]})
(root/'src'/'node-red'/'functions.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
print(f'Extracted {len(manifest)} function nodes')
