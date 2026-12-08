// index.js

import { event_types, eventSource } from '../../../../script.js';
import { world_names } from '../../../world-info.js';
import { getContext } from '../../../extensions.js';
import { CONFIG } from './state.js';
import { Actions } from './actions.js';
import { UI } from './ui.js';
import { logger } from './logger.js';
import { initWorldbookRegex } from './worldbook-regex.js';
import { applyWorldbookRuntime, commitWorldbookDraws } from './worldbook-random.js';
import { initWorldbookQuick } from './worldbook-quick.js';
import { applyLayoutEntries, relinkLayoutChat } from './layout-store.js';
import { beginLayoutGeneration, recordLayoutActivation, finishLayoutGeneration, recordLayoutOutgoing, recordLayoutScan, persistLayoutRelink } from './layout-runtime.js';
import { wbIcon } from './worldbook-theme.js';

jQuery(async () => {

    const injectButton = () => {
        if (document.getElementById(CONFIG.btnId)) return;
        const container = document.querySelector('#options .options-content');

        if (container) {
            const targetClasses = 'interactable';
            const html = `
                <a id="${CONFIG.btnId}" class="${targetClasses}" title="世界书管理" tabindex="0">
                    ${wbIcon('book')}
                    <span>世界书</span>
                </a>
            `;

            $(container).append(html);

            $(`#${CONFIG.btnId}`).on('click', (e) => {
                e.preventDefault();
                $('#options').hide();
                UI.open();
            });

            logger.info("Button injected successfully into .options-content.");
        } else {
            logger.warn("Target container #options .options-content not found. Button injection skipped.");
        }
    };

    injectButton();

    let layoutOpening = false;
    document.addEventListener('kelaode:open-layout', async event => {
        if (layoutOpening) return;
        layoutOpening = true;
        try {
            const { openLayoutEditor } = await import('./layout-ui.js');
            await openLayoutEditor({ view: event.detail?.view === 'snapshots' ? 'snapshots' : 'layout' });
        } catch {
            toastr.error('无法打开注入布局，请重试');
            logger.warn('Layout editor open failed.');
        } finally {
            layoutOpening = false;
        }
    });
    const on = (name, handler) => {
        if (event_types[name]) eventSource.on(event_types[name], handler);
    };
    for (const name of ['CHAT_CHANGED', 'CHARACTER_SELECTED', 'GROUP_SELECTED']) {
        on(name, () => document.dispatchEvent(new Event('kelaode:layout-context-changed')));
    }
    on('CHAT_RENAMED', event => persistLayoutRelink(settings => relinkLayoutChat(settings, event))
        .catch(() => logger.warn('Chat layout relink was not confirmed.')));
    on('WORLDINFO_SCAN_DONE', args => recordLayoutScan(args, getContext()));
    on('CHAT_COMPLETION_SETTINGS_READY', payload => recordLayoutOutgoing(payload, getContext()));
    on('GENERATION_STARTED', (type, options, dryRun) => beginLayoutGeneration(getContext(), type, options, dryRun));
    on('GENERATION_ENDED', () => finishLayoutGeneration(getContext()));
    on('GENERATION_STOPPED', () => finishLayoutGeneration(getContext()));
    on('WORLDINFO_ENTRIES_LOADED', lore => applyWorldbookRuntime(lore, getContext(), world_names, Math.random, applyLayoutEntries, getContext)
        .catch(error => logger.error('Worldbook runtime update failed:', error)));
    on('WORLD_INFO_ACTIVATED', entries => {
        const ctx = getContext();
        recordLayoutActivation(entries, ctx);
        return commitWorldbookDraws(entries, ctx);
    });

    const performInit = async () => {
        try {
            await initWorldbookRegex().catch(error => logger.error('Worldbook regex initialization failed:', error));
            await Actions.init();
            initWorldbookQuick();
            logger.info("Pre-loading complete.");
        } catch (e) {
            logger.error("Pre-loading failed:", e);
        }
    };

    if (typeof world_names === 'undefined') {
        logger.info("Waiting for APP_READY...");
        eventSource.on(event_types.APP_READY, performInit);
    } else {
        performInit();
    }

    logger.info("Enhanced Script Loaded");
});