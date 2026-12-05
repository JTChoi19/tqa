"""Python reference run (frozen tqa modules via docs/py/webapp.py) for the parity test.
usage: python py_ref.py manifest.json stock.csv|- settings.json out.json [bt]
Use pandas 2.2 (the version the old Pyodide site ran) for an exact comparison."""
import json, sys, time
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent)); sys.path.insert(0, str(HERE))
import webapp as W

man, stock, sett, out = sys.argv[1:5]
t0 = time.time()
r = json.loads(W.load_upload(open(man).read()))
if 'error' in r:
    json.dump({'error': r['error']}, open(out, 'w')); sys.exit()
t1 = time.time()
if stock != '-':
    W.load_stock(open(stock).read())
run = json.loads(W.run(open(sett).read()))
t2 = time.time()
plan = W.ST['plan']
res = {'caps': r['caps'], 'audit': r['audit'], 'run': run,
       'plan': {m: [int(row['S']), int(row['current_level']), row['action'], round(float(row['mu']), 6)] for m, row in plan.iterrows()},
       'parts': json.loads(W.parts('{}')), 'times': {'load': t1 - t0, 'run': t2 - t1}}
if len(sys.argv) > 5:
    t3 = time.time(); res['analyst'] = json.loads(W.analyst('{"run": true}')); res['times']['bt'] = time.time() - t3
json.dump(res, open(out, 'w'), default=str)
