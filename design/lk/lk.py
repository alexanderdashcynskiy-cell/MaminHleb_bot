import os
os.chdir(os.path.dirname(os.path.abspath(__file__)))
APPBG = open('appbg.css').read().strip()
IMG = 'public/images/'
HEAD = '''<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="public/fonts/fonts.css"><style>
''' + APPBG + '''
*{box-sizing:border-box;margin:0;padding:0}
body{background:#ddd;display:flex;gap:20px;font-family:'Nunito',sans-serif;color:#2a1a0e}
.ph{position:relative;width:440px;height:844px;overflow:hidden;background:var(--app-bg)}
.tb{position:absolute;left:50%;bottom:18px;transform:translateX(-50%);width:404px;height:66px;border-radius:33px;background:rgba(255,252,247,.94);box-shadow:0 10px 30px rgba(61,31,10,.15);display:flex;align-items:center;justify-content:space-around;font:700 11px 'Nunito';color:#8a6e52}
.tb b{color:#A8741E}
.fr{position:absolute;inset:5px;border:1px solid rgba(255,240,214,.55);border-radius:19px;pointer-events:none;z-index:2}
.frl{position:absolute;inset:5px;border:1px solid rgba(192,137,47,.4);border-radius:19px;pointer-events:none}
.sv{display:inline-block;vertical-align:middle}
.chev{margin-left:auto;color:#C0A080;font:900 18px 'Nunito'}
'''
TB = '<div class="tb"><span>Главная</span><span>Предзаказ</span><span>QR</span><span>Корзина</span><b>Профиль</b></div>'
def ic(path, c='#A8741E', s=22):
    return '<svg class="sv" width="%d" height="%d" viewBox="0 0 24 24" fill="none" stroke="%s" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">%s</svg>' % (s, s, c, path)
I_BAG = '<path d="M5 8h14l-1 12H6L5 8z"/><path d="M9 8V6a3 3 0 016 0v2"/>'
I_HEART = '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0112 7a4.3 4.3 0 017.5 2.8C19.5 15.4 12 20 12 20z"/>'
I_GIFT = '<rect x="3.5" y="9" width="17" height="11" rx="1.5"/><path d="M3.5 9h17v3h-17zM12 9v11M12 9c-2-3-6-3-6-.5S12 9 12 9zM12 9c2-3 6-3 6-.5S12 9 12 9z"/>'
I_USER = '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c1-4 4-6 7-6s6 2 7 6"/>'
I_BELL = '<path d="M6 16V11a6 6 0 0112 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 004 0"/>'
I_PIN = '<path d="M12 21s-6.5-6.2-6.5-11A6.5 6.5 0 0118.5 10c0 4.8-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>'

# ───────── L1 — «Тёмная шапка + клубная карта»: как предзаказ/хиты
L1_CSS = '''
.h1{position:relative;height:250px;border-radius:0 0 34px 34px;overflow:hidden;background:url(public/images/preorder-hero.webp) 62% 55%/cover,#3a2210}
.h1::after{content:'';position:absolute;inset:0;background:linear-gradient(180deg,rgba(40,20,6,.55),rgba(40,20,6,.25) 40%,rgba(40,20,6,.75))}
.h1 .in{position:absolute;left:22px;right:22px;top:62px;z-index:2;display:flex;align-items:center;gap:14px}
.av{width:62px;height:62px;border-radius:50%;display:grid;place-items:center;background:#FFF8EE;font:italic 700 28px 'Playfair Display',serif;color:#A8741E;box-shadow:0 0 0 3px rgba(243,199,102,.8)}
.h1 em{display:block;font:italic 400 17px 'Playfair Display',serif;color:#F3C766}
.h1 b{display:block;font:900 26px/1.1 'Nunito';letter-spacing:.06em;text-transform:uppercase;color:#FFF7EA}
.h1 small{display:block;font:700 12px 'Nunito';color:rgba(255,241,220,.8);margin-top:3px}
.club{position:relative;margin:-92px 18px 0;height:150px;border-radius:24px;z-index:3;overflow:hidden;background:radial-gradient(130% 160% at 15% 0%,#7a4a26,#4a2a12);box-shadow:0 16px 30px rgba(61,31,10,.35);padding:20px 22px;color:#FFF7EA}
.club img{position:absolute;right:-20px;top:-16px;width:170px;opacity:.16;filter:invert(1) sepia(1) saturate(3) hue-rotate(5deg)}
.club small{font:800 10px 'Nunito';letter-spacing:.2em;text-transform:uppercase;color:#F3C766}
.club .n{font:italic 700 40px/1.1 'Playfair Display',serif;color:#FFF7EA;margin-top:8px}
.club .s{font:700 12px 'Nunito';color:rgba(255,241,220,.8)}
.club .pill{position:absolute;right:16px;bottom:16px;padding:10px 16px;border-radius:20px;background:linear-gradient(135deg,#F5C451,#E39E1E);color:#3a2210;font:900 11px 'Nunito';letter-spacing:.08em;text-transform:uppercase}
.t2{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:16px 18px 0}
.tile{position:relative;height:130px;border-radius:24px;overflow:hidden;background:#6e4020;box-shadow:0 10px 22px rgba(61,31,10,.2)}
.tile i{position:absolute;inset:0;background-size:cover;background-position:center}
.tile::after{content:'';position:absolute;inset:0;background:linear-gradient(0deg,rgba(90,52,24,.95),rgba(90,52,24,.2) 70%)}
.tile .tx{position:absolute;left:16px;bottom:14px;z-index:3;line-height:1}
.tile .tx em{display:block;font:italic 400 19px 'Playfair Display',serif;color:#F3C766}.tile .tx b{display:block;font:900 11px 'Nunito';letter-spacing:.1em;text-transform:uppercase;color:#FFF7EA;margin-top:3px}
.tile .cnt{position:absolute;right:12px;top:12px;z-index:3;min-width:28px;height:28px;padding:0 8px;border-radius:14px;background:#F3C766;font:900 12px/28px 'Nunito';text-align:center;color:#3a2210}
.lst{margin:14px 18px 0;border-radius:24px;background:#FFF8EE;box-shadow:0 8px 20px rgba(61,31,10,.07);overflow:hidden}
.lst div{display:flex;align-items:center;gap:14px;padding:14px 18px;font:800 15px 'Nunito';border-bottom:1px solid rgba(192,137,47,.15)}
.lst div:last-child{border:0}
.lst small{display:block;font:700 11px 'Nunito';color:#A08060}
'''
def L1():
    return L1_CSS, ('<div class="ph"><div class="h1"><div class="in"><span class="av">А</span><div><em>Добрый вечер,</em><b>Анна</b><small>+375 29 111-22-33</small></div></div></div>'
        '<div class="club"><img src="' + IMG + 'logo-round.webp"><small>Клубная карта Alexandroff</small><div class="n">Скоро</div><div class="s">Бонусы за каждый заказ</div><span class="pill">Пригласить друга</span></div>'
        '<div class="t2"><div class="tile"><i style="background-image:url(' + IMG + 'hero-bread.webp)"></i><span class="cnt">3</span><div class="tx"><em>Мои</em><b>заказы</b></div></div>'
        '<div class="tile"><i style="background-image:url(' + IMG + 'new_croissant.jpeg)"></i><span class="cnt">5</span><div class="tx"><em>Моё</em><b>избранное</b></div></div></div>'
        '<div class="lst"><div>' + ic(I_USER) + '<span>Личные данные<small>имя, телефон, адрес</small></span><span class="chev">›</span></div>'
        '<div>' + ic(I_BELL) + '<span>Уведомления</span><span class="chev">›</span></div>'
        '<div>' + ic(I_PIN) + '<span>Моя пекарня<small>Витебск, ул. Ленина, 74</small></span><span class="chev">›</span></div></div>' + TB + '</div>')

# ───────── L2 — «Светлый с логотипом»: кремовый, логотип-печать, золотая карта бонусов
L2_CSS = '''
.h2{display:flex;flex-direction:column;align-items:center;padding-top:50px}
.h2 .av2{position:relative;width:92px;height:92px;border-radius:50%;display:grid;place-items:center;background:#FFF8EE;font:italic 700 40px 'Playfair Display',serif;color:#A8741E;box-shadow:0 0 0 1px rgba(192,137,47,.5),0 0 0 6px #FFF8EE,0 0 0 7px rgba(192,137,47,.35),0 10px 24px rgba(61,31,10,.15)}
.h2 .nm{font:italic 700 34px/1.1 'Playfair Display',serif;color:#3a2210;margin-top:14px}
.h2 small{font:700 12px 'Nunito';letter-spacing:.14em;text-transform:uppercase;color:#A8741E;margin-top:2px}
.gc{position:relative;margin:18px 18px 0;padding:18px 20px;border-radius:24px;background:linear-gradient(135deg,#F6D07A,#E2A73A);box-shadow:0 12px 26px rgba(201,150,46,.35);display:flex;align-items:center;gap:16px}
.gc .frl{border-color:rgba(255,255,255,.6)}
.gc img{width:62px;height:62px;filter:brightness(.55) sepia(.4)}
.gc div{flex:1;line-height:1.15}.gc small{font:800 10px 'Nunito';letter-spacing:.18em;text-transform:uppercase;color:#6b4423}
.gc b{display:block;font:italic 700 28px 'Playfair Display',serif;color:#3a2210}
.gc>span:last-child{font:900 11px 'Nunito';padding:9px 14px;border-radius:18px;background:#3a2210;color:#F3C766;letter-spacing:.06em;text-transform:uppercase}
.g4{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:14px 18px 0}
.g4 div{position:relative;height:108px;padding:16px;border-radius:24px;background:#FFF8EE;box-shadow:0 8px 20px rgba(61,31,10,.07)}
.g4 b{position:absolute;left:16px;bottom:14px;font:italic 700 18px 'Playfair Display',serif;color:#5a3418}
.g4 small{position:absolute;right:14px;top:16px;font:900 12px 'Nunito';color:#A8741E}
.bk{position:relative;margin:14px 18px 0;padding:16px 18px;border-radius:24px;background:#FFF8EE;display:flex;align-items:center;gap:14px;box-shadow:0 8px 20px rgba(61,31,10,.07)}
.bk div{flex:1;line-height:1.25}.bk b{font:italic 700 18px 'Playfair Display',serif;color:#5a3418}.bk small{display:block;font:700 12px 'Nunito';color:#A08060}
.bk span{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:#5a3418;color:#F3C766;font:900 16px 'Nunito'}
'''
def L2():
    tile = lambda i, t, c='': '<div><span class="frl"></span>' + ic(i, '#A8741E', 26) + ('<small>%s</small>' % c if c else '') + '<b>' + t + '</b></div>'
    return L2_CSS, ('<div class="ph"><div class="h2"><span class="av2">А</span><span class="nm">Анна</span><small>+375 29 111-22-33 · изменить</small></div>'
        '<div class="gc"><span class="frl"></span><img src="' + IMG + 'logo-round.webp"><div><small>Бонусный счёт</small><b>Скоро</b></div><span>Друзьям</span></div>'
        '<div class="g4">' + tile(I_BAG, 'Мои заказы', '3') + tile(I_HEART, 'Избранное', '5') + tile(I_USER, 'Личные данные') + tile(I_BELL, 'Уведомления') + '</div>'
        '<div class="bk">' + ic(I_PIN, '#A8741E', 26) + '<div><b>Моя пекарня</b><small>Витебск, ул. Ленина, 74 · до 20:00</small></div><span>→</span></div>' + TB + '</div>')

# ───────── L3 — «Как плашки главной»: кремовые плашки с вырезами и иллюстрациями, как «Приведи друга»
L3_CSS = '''
.hd3{display:flex;align-items:center;gap:14px;padding:56px 22px 0}
.hd3 .av{width:56px;height:56px;border-radius:50%;display:grid;place-items:center;background:#FFF8EE;font:italic 700 26px 'Playfair Display',serif;color:#A8741E;box-shadow:0 0 0 2px rgba(192,137,47,.6),0 6px 14px rgba(61,31,10,.12)}
.hd3 div{flex:1;line-height:1.1}.hd3 em{display:block;font:italic 400 15px 'Playfair Display',serif;color:#A8741E}.hd3 b{font:900 24px 'Nunito';letter-spacing:.05em;text-transform:uppercase;color:#3a2210}
.hd3 .ed{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:#FFF8EE;box-shadow:0 4px 12px rgba(61,31,10,.08)}
.tk{position:relative;margin:16px 18px 0;padding:16px 16px 16px 118px;min-height:112px;border-radius:20px;background:linear-gradient(180deg,#FFFBF5,#FCF3E6);box-shadow:0 8px 20px rgba(61,31,10,.08);
 -webkit-mask:radial-gradient(circle at 0 50%,transparent 11px,#000 11.5px) left/51% 100% no-repeat,radial-gradient(circle at 100% 50%,transparent 11px,#000 11.5px) right/51% 100% no-repeat}
.tk .frl{inset:6px;border-radius:15px}
.tk .pic{position:absolute;left:16px;top:50%;transform:translateY(-50%);width:86px;height:86px;border-radius:14px;background:#F6EADB;display:grid;place-items:center}
.tk .pic img{width:70px}
.tk em{display:block;font:italic 700 22px/1.1 'Playfair Display',serif;color:#3a2210}
.tk small{display:block;font:700 12px 'Nunito';color:#8a6e52;margin-top:4px}
.tk .cta{display:inline-block;margin-top:10px;padding:8px 16px;border-radius:16px;background:linear-gradient(135deg,#F5C451,#E39E1E);font:900 11px 'Nunito';color:#3a2210}
.rw{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:14px 18px 0}
.rw div{position:relative;height:98px;border-radius:20px;background:#FFF8EE;box-shadow:0 8px 18px rgba(61,31,10,.07);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;font:800 12px 'Nunito';color:#5a3418;text-align:center}
.rw .frl{inset:5px;border-radius:15px}
'''
def L3():
    tk = lambda pic, t, s, cta='': ('<div class="tk"><span class="frl"></span><span class="pic">' + pic + '</span><em>' + t + '</em><small>' + s + '</small>'
                                   + ('<span class="cta">' + cta + '</span>' if cta else '') + '</div>')
    return L3_CSS, ('<div class="ph"><div class="hd3"><span class="av">А</span><div><em>Мой кабинет</em><b>Анна</b></div><span class="ed">' + ic('<path d="M4 20h4L19 9l-4-4L4 16z"/>', '#A8741E', 18) + '</span></div>'
        + tk('<img src="' + IMG + 'logo-round.webp">', 'Бонусный счёт', 'Скоро · баллы за каждый заказ', 'Пригласить друга')
        + tk('<img src="' + IMG + 'cart-empty.webp" style="width:80px">', 'Мои заказы', '3 заказа · последний 5 декабря')
        + tk('<img src="' + IMG + 'ob-gift.webp" style="width:58px">', 'Приведи друга', 'Подарок вам обоим')
        + '<div class="rw"><div><span class="frl"></span>' + ic(I_HEART, '#A8741E', 24) + 'Избранное</div><div><span class="frl"></span>' + ic(I_USER, '#A8741E', 24) + 'Мои данные</div><div><span class="frl"></span>' + ic(I_PIN, '#A8741E', 24) + 'Пекарня</div></div>'
        + TB + '</div>')

css = body = ''
for f in (L1, L2, L3):
    c, b = f(); css += c; body += b
open('LK.html', 'w', encoding='utf-8').write(HEAD + css + '</style></head><body>' + body + '</body></html>')
print('ok')
