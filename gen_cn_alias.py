# -*- coding: utf-8 -*-
"""生成棋手罗马字名 -> 中文名别名映射，写入 app.js 常量。"""
import json, re, io

DATA = json.load(open('renju-library.json', encoding='utf-8'))
games = DATA['games']
names = sorted({g.get('black','') for g in games} | {g.get('white','') for g in games})

# 1) 显式全名映射（中国/韩国/欧洲音译 + 需要纠正的日本名）
FULL = {
    # 中国棋手（拼音 -> 中文，采用常见写法）
    'Cao Dong': '曹冬', 'Mei Fan': '梅凡', 'Lin Huang-Yu': '林晃宇',
    'Chen Ko-Han': '陈科翰', 'Lan Zhiren': '蓝志仁', 'Qi Guan': '祁观',
    'Wu Di': '吴迪', 'He Shujun': '何书俊', 'Lu Hai': '陆海',
    'Ni Zhongxing': '倪中星', 'Wang Qingqing': '王青青', 'Zhang Jinyu': '张金宇',
    'Zhu Jianfeng': '朱建锋', 'Dai Xiaohan': '戴小涵', 'Huang Jin-xian': '黄金贤',
    'Zhong Yuyang': '钟宇阳', 'Chen Haoyuan': '陈浩源', 'Wan Junhong': '万俊宏',
    'Lin Sheng-Min': '林圣敏', 'Liang Zhong': '梁中', 'Huang Daxing': '黄大兴',
    'Zhang Xiaojian': '张晓建', 'Huang Jianguang': '黄建光', 'Zhao Yun': '赵云',
    'Jiao Zhengrui': '焦正瑞', 'Kang Zheming': '康哲明', 'Tang Kai Lam': '邓启林',
    'Xia Jianjin': '夏建金', 'Cai Ziyang': '蔡子阳', 'Ma Zixuan': '马子轩',
    'Zhou Nan': '周南', 'Lu Yi': '陆毅', 'Wang Junkai': '王俊凯',
    'Cui Zhanming': '崔战明', 'Xiao Yikang': '肖一康', 'Chen Chao': '陈超',
    'Meng Jiehuan': '孟洁欢', 'Wang Jiaxin': '王佳欣', 'Kang Tingrui': '康廷瑞',
    'Xu Yepeng': '徐业鹏', 'Peng Weigang': '彭卫刚', 'Tong Chen': '童晨',
    'Li Jiajun': '李佳俊', 'Zhuang Yixiang': '庄逸翔', 'Pan Wei': '潘伟',
    'Liu Qin': '刘勤', 'Liao Junhao': '廖俊豪', 'Zhang Shuo': '张硕',
    'Yu Ning': '于宁', 'Li Xiaoqing': '李小青', 'Xu Jiaqi': '徐佳琪',
    'Zhang Xinyi': '张欣怡', 'Li Kun-Ning': '李坤宁', 'Chang Yung-Chuan': '张永川',
    'Lin Chiao-Ying': '林巧英', 'Tai Han-Yu': '戴涵宇', 'Chang Yi-Feng': '张逸峰',
    'Wai Chan Keong': '韦陈强', 'Chou Huang Yu-Chien': '周皇宇谦',
    'Hou I-Cheng': '侯宜成', 'Lin Liu-Min': '林柳敏', 'Lin Shu-Hsuan': '林书轩',
    # 韩国棋手
    'Lee Hyeon': '李铉', 'Lee Hyeon-woo': '李铉宇', 'Lee Ho June': '李浩俊',
    'Lee Young-hoon': '李英勋', 'Kim Doh-hyoung': '金道亨', 'Kim Ji-woo': '金智宇',
    'Kim Ra-on': '金罗温', 'Kim Byoung-Jun': '金炳俊', 'Kang Sang-min': '姜相敏',
    'Cha Seung-hyun': '车胜铉', 'Heo Jeong-bin': '许正彬', 'Seo Tae-woong': '徐泰雄',
    # 俄罗斯 / 欧洲棋手（常见中文音译，以姓氏为主）
    'Vladimir Sushkov': '苏什科夫', 'Ando Meritee': '梅里提', 'Tunnet Taimla': '泰姆拉',
    'Stefan Karlsson': '卡尔松', 'Mikhail Kozhin': '科任', 'Petter Gardström': '加德斯特罗姆',
    'Igor Sinyov': '西尼奥夫', 'Ants Soosõrv': '索瑟夫', 'Aivo Oll': '奥尔',
    'Aldis Reims': '雷姆斯', 'Pavel Salnikov': '萨尔尼科夫', 'Pavel Makarov': '马卡罗夫',
    'Dmitry Epifanov': '叶皮法诺夫', 'Martin Hõbemägi': '海贝马吉', 'Ingvar Sundling': '松德林',
    'Konstantin Chingin': '钦金', 'Albert Poghosyan': '波戈相', 'Konstantin Nikonov': '尼科诺夫',
    'Nikolay Mikhailov': '米哈伊洛夫', 'Tord Andersson': '安德松', 'Jan Palmgren': '帕尔姆格伦',
    'Joachim Gaulitz': '高利茨', 'Andry Purk': '普尔克', 'Natalya Nikonova': '尼科诺娃',
    'Yulia Savrasova': '萨夫拉索娃', 'Maxim Karasyov': '卡拉肖夫', 'Dmitry Ilyin': '伊林',
    'Sergey Artemyev': '阿尔捷米耶夫', 'Oleg Fedorkin': '费多尔金', 'Denis Fedotov': '费多托夫',
    'Nikolai Burtsev': '布尔采夫', 'Viktor Balabhai': '巴拉巴伊', 'Mikhail Kuleshov': '库列绍夫',
    'Eduard Voskanyan': '沃斯坎扬', 'Alexander Klimashin': '克利马申', 'Martin Carlsson': '卡尔松',
    'Ondřej Nykl': '尼克尔', 'Alexander Pinsky': '平斯基', 'Danila Gromov': '格罗莫夫',
    'Robert Bakanyan': '巴卡尼扬', 'Artem Perfilev': '佩尔菲列夫', 'Victoria Al': '阿尔',
    'Ilya Gavryshkiv': '加夫里什基夫', 'Artem Izhmiakov': '伊日米亚科夫', 'Nikita Chesnokov': '切斯诺科夫',
    'Gleb Malkov': '马尔科夫', 'Dmitry Slepukhin': '斯列普欣', 'Arsen Bakanyan': '巴卡尼扬',
    'Margarita Ananyeva': '阿纳尼耶娃', 'Michael Unterweger': '翁特韦格', 'Arnis Veidemanis': '韦德马尼斯',
    'Villem Mesila': '梅西拉', 'Yuriy Tarannikov': '塔兰尼科夫', 'Alexander Lisyutin': '利修京',
    'Anna Bragina': '布拉金娜', 'Pavel Noskov': '诺斯科夫', 'Ivan Ivanov': '伊万诺夫',
    'Konstantin Kazantsev': '卡赞采夫', 'Maksim Startsev': '斯塔尔采夫', 'Stepan Potapov': '波塔波夫',
    'Egor Pavlovskiy': '巴甫洛夫斯基', 'Mikhail Sidorov': '西多罗夫', 'Arseniy Sankovsky': '桑科夫斯基',
    'Iaroslav Rogozinskii': '罗戈津斯基', 'Konstantin Zolotarev': '佐洛塔廖夫', 'Vsevolod Zubov': '祖博夫',
    'Maxim Lutsev': '卢采夫', 'Eva Gasanova': '加萨诺娃', 'Aleksandra Zvereva': '兹韦列娃',
    'Tamara Merzlaya': '梅尔兹拉亚', 'Arina Evgrafova': '叶夫格拉福娃', 'Artem Antsiferov': '安齐费罗夫',
    'Konstantin Borodin': '博罗金', 'Aleksandra Bova': '博娃', 'Alexander Talkovsky': '塔尔科夫斯基',
    'Darina Nikitina': '尼基京娜', 'Nataliya Zvezdina': '兹韦兹金娜', 'Valeria Ovcharenko': '奥夫恰连科',
    'Anna Fokicheva': '福基切娃', 'Stepan Peskov': '佩斯科夫', 'Maksim Averin': '阿韦林',
    'Victor Zarubin': '扎鲁宾', 'Polina Kovaleva': '科瓦列娃', 'Matvei Letovaltsev': '列托瓦利采夫',
    'Artem Zolotarev': '佐洛塔廖夫', 'Artem Sedunov': '谢杜诺夫', 'Gleb Kalandarov': '卡拉达罗夫',
    'Danila Ananyev': '阿纳尼耶夫', 'Lilia Ivanova': '伊万诺娃', 'Ekaterina Repnitsina': '列普尼齐娜',
    'Milana Kazantseva': '卡赞采娃', 'Valeria Vereshagina': '韦列夏金娜', 'Nikita Strashnenkov': '斯特拉什年科夫',
    'Mihkel Veer': '韦尔', 'Kuno Kolk': '科尔克', 'Tristan Krabi': '克拉比',
    'Oleg Erin': '叶林', 'Inna Shulgina': '舒尔金娜', 'Olga Samsonova': '萨姆索诺娃',
    'Taisiia Goncharova': '贡恰罗娃', 'Darina Pleshkova': '普列什科娃', 'Nonna Salnikova': '萨尔尼科娃',
    'Oleg Kalnitsky': '卡尔尼茨基', 'Georg-Romet Topkin': '托普金', 'Erko Olumets': '奥卢梅茨',
    'Tauri Purk': '普尔克', 'Johann Lents': '伦茨', 'Angelina Kozenkova': '科津科娃',
    'Denis Kachaev': '卡恰耶夫', 'Vladimir Filinov': '菲利诺夫', 'Timo Ilu': '伊卢',
    'Bjorn Eriksson': '埃里克松', 'Vjacheslav Brover': '布罗韦尔', 'Ester Eggert': '埃格特',
    'Irene Karlsson': '卡尔松', 'Artis Gaujens': '高延斯', 'Andrey Antonov': '安东诺夫',
    'Dmitry Krasnonosov': '克拉斯诺诺索夫', 'Viktor Golosov': '戈洛索夫', 'Sergey Filippov': '菲利波夫',
    'Anastasiya Sokolova': '索科洛娃', 'Oleg Bezkrovny': '别兹克罗夫内', 'Artur Gorshenkov': '戈尔申科夫',
    'Alexander Nosovsky': '诺索夫斯基', 'Nikolay Alexandrov': '亚历山德罗夫', 'Yelena Lebedeva': '列别杰娃',
    'Mikhail Kazarin': '卡扎林', 'Sergey Smirnov': '斯米尔诺夫', 'Alexander Mikhailov': '米哈伊洛夫',
    'Pavel Varakin': '瓦拉金', 'Alexey Ivanov': '伊万诺夫', 'Sergey Artemiev': '阿尔捷米耶夫',
    'V. Zavorotkin': '扎沃罗特金', 'Yury Malikov': '马利科夫', 'Sergey Kalashnik': '卡拉什尼克',
    'Alexander Nadtochy': '纳兹托奇', 'Armen Khurshudjan': '胡尔舒贾恩', 'Gennady Beloutov': '别洛乌托夫', 'Ekaterina Rumyantseva': '鲁缅采娃', 'Evgeniy Bobkov': '博布科夫', 'A Avots': '阿沃茨',
}

# 2) 日本棋手：姓 + 名 拆分组合
SUR = {
 'Okabe':'冈部','Nara':'奈良','Kamiya':'神谷','Hasegawa':'长谷川','Nakayama':'中山',
 'Nakamura':'中村','Sagara':'相良','Yamaguchi':'山口','Oosumi':'大隅','Inoue':'井上',
 'Kawamura':'川村','Iio':'饭尾','Ishitani':'石谷','Nishizono':'西园','Hayakawa':'早川',
 'Koyama':'小山','Nishimura':'西村','Ono':'小野','Kawamoto':'川本','Sato':'佐藤',
 'Tanno':'丹野','Kuga':'久贺','Kawada':'川田','Maruyama':'丸山','Kawaai':'河合',
 'Tachi':'馆','Suzuki':'铃木','Morishita':'森下','Takazawa':'高泽','Yamamoto':'山本',
 'Yoda':'依田','Nishiyama':'西山','Gakumazawa':'学泽','Miyamoto':'宫本','Fukada':'深田',
 'Shimura':'志村','Kawano':'川野','Mano':'真野','Isobe':'矶部','Takahashi':'高桥',
 'Kato':'加藤','Nishimura':'西村','Ishizuka':'石冢','Watanabe':'渡边','Tanaka':'田中',
 'Kimura':'木村','Saito':'斋藤','Suzuki':'铃木','Yamada':'山田','Kobayashi':'小林',
 'Kawasaki':'川崎','Nakagawa':'中川','Ito':'伊藤','Matsumoto':'松本','Takahata':'高畑',
}
GIV = {
 'Hiroshi':'弘','Hideki':'秀树','Shunsuke':'俊介','Kazuto':'一人','Tomoharu':'智晴',
 'Shigeru':'茂','Takashi':'高','Yusui':'悠水','Yuuki':'悠希','Fumiya':'文也',
 'Norihiko':'范彦','Yoshihiro':'义弘','Shin-ichi':'真一','Norio':'典生','Yoshimi':'芳美',
 'Jun':'纯','Toshio':'敏雄','Takayuki':'隆之','Shoma':'翔马','Ryuya':'龙也',
 'Yoshitaka':'义隆','Akio':'昭夫','Miki':'美树','Yasushi':'安','Hitoshi':'仁',
 'Masaya':'正也','Yuta':'悠太','Hiroyoshi':'义吉','Nagayoshi':'长吉','Yasuhiro':'泰弘',
 'Takesi':'武','Atsushi':'敦','Hideaki':'秀明','Syunju':'俊寿','Ren':'莲',
 'Hiroki':'博树','Takahisa':'贵久','Yoshihisa':'义久','Taizan':'泰山','Hisashi':'久',
 'Daisuke':'大辅','Takeshi':'武','Yusuke':'佑介','Toshikazu':'敏和','Yasuyuki':'泰之',
}

alias = {}
for n in names:
    if n in FULL:
        alias[n] = FULL[n]
        continue
    parts = n.split(' ')
    if len(parts) == 2 and parts[0] in SUR and parts[1] in GIV:
        alias[n] = SUR[parts[0]] + GIV[parts[1]]

# 补充：即使名不在表里，只要有姓也允许「姓」搜到（单独存 SUR Alias）
print('total names', len(names), 'aliased', len(alias))
missing = [n for n in names if n not in alias]
print('missing', len(missing))
for n in missing: print('  ', n)

out = io.StringIO()
out.write('  const LIB_CN_ALIAS = {\n')
for n in sorted(alias):
    out.write('    ' + json.dumps(n, ensure_ascii=False) + ': ' + json.dumps(alias[n], ensure_ascii=False) + ',\n')
out.write('  };\n')
open('cn_alias_snippet.txt', 'w', encoding='utf-8').write(out.getvalue())
print('snippet bytes', len(out.getvalue().encode('utf-8')))
