# -*- coding: utf-8 -*-
"""从 RenjuNet 全量 XML 解析棋谱库，生成 renju-library.json。"""
import re, json, html, os

XML = os.environ.get('RENJU_XML', '/tmp/renju_partial.xml')
s = open(XML, encoding='utf-8', errors='ignore').read()

def attrs(tag):
    return dict(re.findall(r'(\w+)="([^"]*)"', tag))

# 1) 玩家（含官方 native_name 中文名）
players = {}
for m in re.finditer(r'<player\s([^>]*)/?>', s):
    a = attrs(m.group(1))
    if 'id' not in a: continue
    name = (a.get('name','') + ' ' + a.get('surname','')).strip()
    players[a['id']] = {
        'roman': name,
        'native': a.get('native_name',''),
        'dispId': a.get('disp_id',''),
        'country': a.get('country',''),
    }

# 2) 赛事
tournaments = {}
for m in re.finditer(r'<tournament\s([^>]*)/?>', s):
    a = attrs(m.group(1))
    if 'id' not in a: continue
    tournaments[a['id']] = a

# 3) 等级分（rating.renju.net players.html 已抓，但 XML 无等级分；沿用旧库按 roman 名关联）
old = json.load(open('renju-library.json', encoding='utf-8'))
rating_by_roman = {}
for g in old.get('games', []):
    if g.get('blackRating'): rating_by_roman[g.get('black','')] = g['blackRating']
    if g.get('whiteRating'): rating_by_roman[g.get('white','')] = g['whiteRating']

# 4) 规则映射：29 种 RenjuNet 规则 -> 本站 8 种 key
# 本站: freestyle(无禁), forbidden(简单有禁), oneswap(一手交换), swap2(Swap2长连不胜),
#       rif, yamaguchi, sosof8, taraguchi10
RULE_MAP = {
 '1':'rif','2':'taraguchi10','3':'freestyle','4':'freestyle','5':'yamaguchi',
 '6':'freestyle','7':'freestyle','8':'freestyle','9':'freestyle','10':'sosof8',
 '11':'swap2','12':'freestyle','13':'taraguchi10','14':'freestyle','15':'freestyle',
 '16':'taraguchi10','17':'freestyle','18':'sosof8','19':'yamaguchi','20':'sosof8',
 '21':'yamaguchi','22':'sosof8','23':'sosof8','24':'sosof8','25':'taraguchi10',
 '26':'taraguchi10','27':'oneswap','28':'oneswap','29':'taraguchi10',
}

def is_cn(s):
    return bool(re.search(r'[\u4e00-\u9fff]', s or ''))

games = []
seen = set()
for m in re.finditer(r'<game\s([^>]*)>(.*?)</game>', s, re.S):
    a = attrs(m.group(1))
    gid = a.get('id')
    if not gid or gid in seen: continue
    seen.add(gid)
    bp, wp = players.get(a.get('black'),{}), players.get(a.get('white'),{})
    bname, wname = bp.get('roman',''), wp.get('roman','')
    t = tournaments.get(a.get('tournament'), {})
    # 棋谱代码：move 段内空格分隔的坐标，去掉空格即主流无空格格式
    mv = re.search(r'<move>(.*?)</move>', m.group(2), re.S)
    code = re.sub(r'\s+', '', mv.group(1)).lower() if mv else ''
    # 结果：bresult 1=黑胜 0=白胜 0.5=和
    br = a.get('bresult','')
    result = 'WB' if br == '1' else ('BW' if br == '0' else 'D')
    rule_id = a.get('rule','1')
    games.append({
        'id': gid,
        'url': f"https://www.renju.net/tournament/{a.get('tournament','')}/game/{gid}/",
        'black': bname, 'blackId': bp.get('dispId',''),
        'blackCn': bp.get('native','') if is_cn(bp.get('native','')) else '',
        'white': wname, 'whiteId': wp.get('dispId',''),
        'whiteCn': wp.get('native','') if is_cn(wp.get('native','')) else '',
        'result': result,
        'ruleId': rule_id,
        'rule': RULE_MAP.get(rule_id, 'rif'),
        'ruleName': rule_id,
        'opening': '',
        'tournamentId': a.get('tournament',''),
        'tournamentName': t.get('name',''),
        'date': (t.get('start') or t.get('year',''))[:10],
        'code': code,
        'blackRating': rating_by_roman.get(bname, 0),
        'whiteRating': rating_by_roman.get(wname, 0),
    })

out = {
  'source': 'RenjuNet full XML database (renjunet_v10)',
  'fetchedAt': '2026-12-05',
  'ratingCount': len(rating_by_roman),
  'gameCount': len(games),
  'playerCount': len(players),
  'games': games,
}
path = 'renju-library.json'
with open(path, 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, separators=(',',':'))
print('games', len(games), 'players', len(players), 'size', os.path.getsize(path))
# 统计
from collections import Counter
print('rule dist', Counter(g['rule'] for g in games).most_common())
nak = [g for g in games if g['blackId']=='010005' or g['whiteId']=='010005']
print('Nakamura Shigeru games', len(nak))
cn = sum(1 for g in games if g['blackCn'] or g['whiteCn'])
print('games with native CN name', cn)
