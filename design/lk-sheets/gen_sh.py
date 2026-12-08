import os,shutil,sys
SRC='/home/user/MaminHleb_bot/bot'
anchor="#screen-profile #lk-contacts{color:rgba(255,241,220,.85);font-size:13px;font-weight:700;margin-top:4px}"
CAR="radial-gradient(120% 140% at 20% 0%,#7a4a26,#5a3418)"
GOLD="linear-gradient(135deg,#F5C451,#E39E1E)"
FR="content:'';position:absolute;border:1px solid rgba(192,137,47,.38);pointer-events:none"
H='#order-history-overlay>div:first-child'
L='#order-history-list>div'
R='#screen-referral'
BODY=f"""
#lk-sheet .lk-sh-card,#lk-sheet .lk-fav,{R} .space-y-3>div,{R} .border-2.border-gold,{L}[style*="background:#fff"]{{position:relative;background:#FFF8EE!important;border:none!important;box-shadow:0 8px 20px rgba(61,31,10,.08)!important}}
#lk-sheet .lk-sh-card::after,{R} .space-y-3>div::after,{R} .border-2.border-gold::after,{L}[style*="background:#fff"]::after{{{FR};inset:5px;border-radius:19px}}
#lk-sheet .lk-seg{{background:#FFF8EE;box-shadow:0 8px 20px rgba(61,31,10,.08),inset 0 0 0 1px rgba(192,137,47,.3)}}
#lk-sheet .lk-fav{{padding:6px}}
#lk-sheet .lk-fav-ph{{border-radius:13px;overflow:hidden}}
#lk-sheet .lk-fav::after{{{FR};inset:2px;border-radius:16px;z-index:1}}
#lk-sheet .lk-fav-x{{z-index:2;top:12px;right:12px}}
#lk-sheet .lk-fav-tx{{padding:8px 6px 6px}}
#lk-sheet .lk-fav-tx b{{color:#3a2210}}
#lk-sheet .lk-fav-tx span{{color:#A8741E}}
#lk-sheet .lk-f span,#lk-sheet .lk-sh-h,{R} h3.font-montserrat{{font:800 10.5px/1.2 'Nunito',sans-serif!important;letter-spacing:.14em;text-transform:uppercase;color:#A8741E!important}}
#lk-sheet .lk-sh-h,{R} h3.font-montserrat{{font-size:11.5px!important;margin-left:6px}}
#lk-sheet .lk-f input{{background:#FFFDF8;border-color:rgba(192,137,47,.32)}}
#lk-sheet .lk-f input:focus{{border-color:#C9962E;box-shadow:0 0 0 3px rgba(243,199,102,.25)}}
#lk-sheet .lk-seg button[aria-checked="true"]{{background:{CAR};color:#F3C766;box-shadow:0 4px 12px rgba(74,42,18,.3)}}
#lk-sheet .lk-btn,{R} [data-action="copyReferralCode"]{{background:{GOLD}!important;color:#3a2210!important}}
#lk-sheet .lk-sw[aria-checked="true"]{{background:{GOLD}}}
#lk-sheet .lk-sw-row b{{font:italic 700 18px/1.2 'Playfair Display',serif;color:#5a3418}}
#lk-sheet .lk-empty b{{font-style:italic;color:#5a3418}}
{R},#order-history-overlay{{background:var(--app-bg)!important}}
{R} .px-4>div:first-child{{position:relative;background:radial-gradient(130% 160% at 15% 0%,#7a4a26,#4a2a12)!important;border:none!important;box-shadow:0 14px 30px rgba(61,31,10,.32)}}
{R} .px-4>div:first-child::after{{{FR};inset:6px;border-color:rgba(255,240,214,.5);border-radius:23px}}
{R} .px-4>div:first-child .text-4xl.mb-2{{display:none}}
{R} .px-4>div:first-child h3{{font-style:italic;color:#FFF7EA!important}}
{R} #coffee-balance{{font:italic 700 54px/1 'Playfair Display',serif!important;color:#F3C766!important}}
{R} .px-4>div:first-child .text-caramel{{color:rgba(255,241,220,.8)!important}}
{R} .space-y-3{{counter-reset:st}}
{R} .space-y-3>div>div:first-child{{font-size:0!important;background:{CAR}!important;box-shadow:0 0 0 2px #FFF8EE,0 0 0 3px rgba(192,137,47,.45)}}
{R} .space-y-3>div>div:first-child::before{{counter-increment:st;content:counter(st);font:italic 700 19px 'Playfair Display',serif;color:#F3C766}}
{R} .space-y-3 .font-semibold{{font:italic 700 16px/1.2 'Playfair Display',serif!important;color:#5a3418!important}}
{R} #referral-code{{color:#5a3418!important}}
{R} .border-2.border-gold .text-xs{{color:#A8741E!important;text-transform:uppercase;letter-spacing:.12em;font-size:10px!important;font-weight:800}}
{L} span[style*="font-size:11px"],{L}>div[style*="font-size:15px"]{{font:800 10px/1.3 'Nunito',sans-serif!important;letter-spacing:.12em;text-transform:uppercase;color:#A8741E!important}}
{L}>div:first-child>span{{font:italic 700 24px/1 'Playfair Display',serif!important;color:#5a3418!important}}
{L} [style*="background:#F2EDE8"]{{background:#F2E8D8!important}}
#order-history-list p[style*="font-weight:600"]{{font:italic 700 22px 'Playfair Display',serif!important;color:#5a3418!important}}
"""
S1=f"""
#lk-sheet .lk-sh-top button,{R}>header>button,{H} button{{background:{CAR}!important;color:#F3C766!important;box-shadow:0 0 0 3px #FFF8EE,0 0 0 4px rgba(192,137,47,.45),0 6px 14px rgba(74,42,18,.3)!important;border-radius:50%!important;width:42px!important;height:42px!important}}
{H} button svg{{stroke:#F3C766}}
{R}>header>button svg{{color:#F3C766}}
#lk-sheet .lk-sh-top h2,{R}>header>h2,{H} div>div>div:first-child{{font:italic 700 30px/1.1 'Playfair Display',serif!important;color:#5a3418!important}}
{R}>header,{H}{{background:transparent!important;box-shadow:none!important}}
{H} #order-history-today-date{{font:800 10.5px 'Nunito',sans-serif!important;letter-spacing:.14em;text-transform:uppercase;color:#A8741E!important;margin-top:5px!important}}
"""
S2=f"""
#lk-sheet .lk-sh-top,{R}>header,{H}{{position:relative;overflow:hidden;padding:calc(max(var(--safe-top,14px),16px) + 22px) 18px 30px!important;margin-bottom:8px;border-radius:0 0 30px 30px;background:url(/images/preorder-hero.webp) 100% 55%/cover no-repeat,#3a2210!important;box-shadow:0 12px 26px rgba(61,31,10,.25)!important}}
{R}>header{{position:sticky!important}}
#lk-sheet .lk-sh-top::before,{R}>header::before,{H}::before{{content:'';position:absolute;inset:0;background:linear-gradient(90deg,rgba(40,20,6,.93) 0%,rgba(40,20,6,.82) 55%,rgba(40,20,6,.3) 92%)}}
#lk-sheet .lk-sh-top>*,{R}>header>*,{H}>*{{position:relative}}
#lk-sheet .lk-sh-top button,{R}>header>button,{H} button{{background:rgba(255,248,238,.12)!important;color:#F3C766!important;box-shadow:inset 0 0 0 1px rgba(243,199,102,.65)!important;border-radius:50%!important;width:42px!important;height:42px!important}}
{H} button svg{{stroke:#F3C766}}
{R}>header>button svg{{color:#F3C766}}
#lk-sheet .lk-sh-top h2,{R}>header>h2,{H} div>div>div:first-child{{font:italic 700 30px/1.1 'Playfair Display',serif!important;color:#F3C766!important}}
{H} #order-history-today-date{{font:800 10.5px 'Nunito',sans-serif!important;letter-spacing:.14em;text-transform:uppercase;color:rgba(255,241,220,.8)!important;margin-top:5px!important}}
#order-history-list{{padding-top:8px!important}}
"""
for k,v in (('sh1',S1),('sh2',S2)):
    d=os.path.join(os.getcwd(),k)
    if os.path.isdir(d): shutil.rmtree(d)
    shutil.copytree(SRC,d,ignore=shutil.ignore_patterns('node_modules'))
    p=os.path.join(d,'index.html'); s=open(p).read()
    assert s.count(anchor)==1
    s=s.replace(anchor,anchor+'\n'+BODY+v); open(p,'w').write(s)
print('ok')
