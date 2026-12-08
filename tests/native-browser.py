"""SillyTavern 1.19.1 browser integration smoke test; isolated loopback only.

Run against a separately created synthetic SillyTavern instance after seeding
the two Fixture books and active bindings. Never point this at production.
"""
import os, re
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

url=os.environ.get('KELAODE_TEST_URL','http://127.0.0.1:18741')
assert urlsplit(url).hostname == '127.0.0.1' and urlsplit(url).port == 18741
dest=Path(os.environ.get('KELAODE_SCREENSHOTS','/tmp/kelaode-screenshots'))
dest.mkdir(parents=True,exist_ok=True)
browser_path=os.environ.get('KELAODE_CHROMIUM','/usr/bin/chromium')
with sync_playwright() as p:
    browser=p.chromium.launch(headless=True,executable_path=browser_path,args=['--no-sandbox'])
    for width,height,scheme in [(390,844,'light'),(1440,1000,'dark')]:
        page=browser.new_page(viewport={'width':width,'height':height},device_scale_factor=1,color_scheme=scheme)
        errors=[]
        settings_calls=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.on('request',lambda r: settings_calls.append(r.url) if '/api/settings/save' in r.url else None)
        page.route('**/*',lambda route: route.continue_() if urlsplit(route.request.url).netloc == '127.0.0.1:18741' else route.abort())
        page.add_init_script("""localStorage.setItem('[SiilyTavern]世界书管理器-首次打开','true');""")
        page.goto(url,wait_until='domcontentloaded')
        page.wait_for_function("document.querySelector('#wb-menu-btn-v6')",timeout=35000)
        page.evaluate("""async scheme => {
            const base='/scripts/extensions/third-party/kelaode/';
            const { THEME_KEY }=await import(base+'state.js');
            localStorage.setItem(THEME_KEY,scheme);
            const w=await import('/scripts/world-info.js');
            w.updateWorldInfoSettings(w.world_info, ['Fixture A','Fixture B']);
            document.querySelector('#wb-menu-btn-v6').click();
        }""",scheme)
        panel=page.locator('#enhanced-wb-panel-v6')
        panel.wait_for()
        page.locator('#wb-loading-layer').wait_for(state='hidden')
        page.screenshot(path=str(dest/f'manager-{scheme}-{width}.png'),animations='disabled')
        page.locator('#btn-wb-layout').click()
        dialog=page.locator('dialog.klu-dialog')
        dialog.wait_for()
        page.get_by_text('Fixture Alpha',exact=True).wait_for(timeout=12000)
        page.get_by_text('Fixture Beta',exact=True).wait_for()
        page.screenshot(path=str(dest/f'layout-{scheme}-{width}.png'),animations='disabled')
        assert page.evaluate("""() => { const d=document.querySelector('dialog.klu-dialog'); return d.getBoundingClientRect().width <= innerWidth + 1 && d.scrollWidth <= d.clientWidth + 1; }""")
        start=len(settings_calls)
        dialog.locator('.klu-row-title').filter(has_text='Fixture Alpha').click()
        dialog.get_by_label('条目正文',exact=True).first.wait_for()
        assert len(settings_calls)==start,'opening/editing layout must not write the source'
        # Escape closes the layout without dismissing the parent editor.
        page.keyboard.press('Escape')
        dialog.wait_for(state='hidden')
        assert panel.is_visible()
        page.locator('#wb-close').click()
        panel.wait_for(state='hidden')
        assert not errors,errors
        print('PASS native UI:',width,scheme)
        page.close()
    browser.close()
