#!/usr/bin/env python3
import json, re
from pathlib import Path

root=Path(__file__).resolve().parents[1]
flow_path=root/'flows'/'flows.json'
manifest_path=root/'src'/'node-red'/'functions.json'
flow=json.loads(flow_path.read_text(encoding='utf-8'))
manifest=json.loads(manifest_path.read_text(encoding='utf-8'))
by_id={m['id']:m for m in manifest}
updated=0
for node in flow:
    if node.get('type')!='function':
        continue
    m=by_id.get(node.get('id'))
    if not m:
        continue
    text=(root/m['file']).read_text(encoding='utf-8')
    # Strip extractor header comments up to first blank line after Node id block.
    text=re.sub(r'^// Node-RED function node:.*?

','',text, flags=re.S)
    node['func']=text
    updated+=1
flow_path.write_text(json.dumps(flow, indent=2, ensure_ascii=False), encoding='utf-8')
(root/'flows'/'flows.min.json').write_text(json.dumps(flow, separators=(',',':'), ensure_ascii=False), encoding='utf-8')
print(f'Synced {updated} function nodes into flows/flows.json')
