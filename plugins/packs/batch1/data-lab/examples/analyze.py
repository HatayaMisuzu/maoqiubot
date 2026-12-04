"""Generate a real reproducible analysis into a NEW explicitly selected directory."""
import argparse
import json
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from backend import DataLab, render_chart

parser=argparse.ArgumentParser()
parser.add_argument('--root',required=True)
args=parser.parse_args()
root=Path(args.root).absolute()
root.mkdir(exist_ok=False,parents=True)
(root/'sales.csv').write_text('region,amount\nNorth,10\nSouth,20\nNorth,15\n',encoding='utf8')
with DataLab(root) as lab:
    lab.load('sales','sales.csv')
    result=lab.query('SELECT region, sum(amount) AS total FROM sales GROUP BY region ORDER BY region')
    assert result['rows']==[['North',25],['South',20]]
    lab.export_json(result,'result.json',confirmed=True)
    values=[dict(zip(result['columns'],row)) for row in result['rows']]
    spec={'$schema':'https://vega.github.io/schema/vega-lite/v6.json','data':{'values':values},'mark':'bar','encoding':{'x':{'field':'region','type':'nominal'},'y':{'field':'total','type':'quantitative'}}}
    lab.export_json(spec,'chart.json',confirmed=True)
    with (root/'chart.svg').open('x',encoding='utf8') as out:out.write(render_chart(spec))
    with (root/'chart.png').open('xb') as out:out.write(render_chart(spec,format='png'))
print(json.dumps({'rows':result['rows'],'duckdb':result['reproducibility']['duckdb'],'registeredWithHost':False}))
