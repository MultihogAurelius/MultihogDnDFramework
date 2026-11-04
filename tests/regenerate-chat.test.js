import { expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { regenerateCommittedReply } from '../public/scripts/multihog/regenerate-chat.js';
const identity={state:'loaded',chatId:'chat-a'};
test('regeneration submits a captured immutable target as a server swipe without changing the transcript', async () => {
    const messages=[{message_id:'message-a',mes:'Committed reply',is_user:false}];const before=structuredClone(messages);
    const submit=jest.fn(async request => request);
    const pending=regenerateCommittedReply({messages,identity,submit});
    expect(messages).toEqual(before);messages[0]={message_id:'foreign',mes:'Other chat'};
    expect(await pending).toEqual({source:'regenerate',mode:'swipe',targetMessageId:'message-a'});expect(submit).toHaveBeenCalledTimes(1);
});
test.each([{messages:[]},{messages:[{message_id:'system-a',is_system:true}]},{messages:[{mes:'Uncommitted'}]}])('invalid regeneration target cannot dispatch: %j', ({messages}) => {
    const submit=jest.fn();expect(() => regenerateCommittedReply({messages,identity,submit})).toThrow(expect.objectContaining({code:'GENERATION_TARGET_REQUIRED'}));expect(submit).not.toHaveBeenCalled();
});
test('user-tail regeneration replies without appending a duplicate user message', async () => {
    const submit=jest.fn(async request=>request);
    await expect(regenerateCommittedReply({messages:[{message_id:'user-a',is_user:true}],identity,submit}))
        .resolves.toEqual({source:'regenerate',mode:'reply',targetMessageId:'user-a'});
});
test('Continue captures the assistant UUID without editing committed text', async () => {
    const messages=[{message_id:'assistant-a',mes:'Existing.'}],submit=jest.fn(async request=>request);
    await expect(regenerateCommittedReply({mode:'continue',messages,identity,submit}))
        .resolves.toEqual({source:'continue',mode:'continue',targetMessageId:'assistant-a'});
    expect(messages[0].mes).toBe('Existing.');
    expect(()=>regenerateCommittedReply({mode:'continue',messages:[{message_id:'u',is_user:true}],identity,submit}))
        .toThrow(expect.objectContaining({code:'GENERATION_TARGET_REQUIRED'}));
});
test('failed load and unsupported prompt overrides fail closed without a browser fallback', () => {
    const submit=jest.fn(),messages=[{message_id:'a'}];
    expect(() => regenerateCommittedReply({messages,identity:{state:'failed'},submit})).toThrow(expect.objectContaining({code:'LOAD_TOKEN_REQUIRED'}));
    expect(submit).not.toHaveBeenCalled();
});
test.each([0, 12])('regeneration rejects unsupported forced speaker index %i', force_chid => {
    const submit = jest.fn();
    expect(() => regenerateCommittedReply({ messages: [{ message_id: 'assistant-a' }], identity, submit,
        options: { force_chid } })).toThrow(expect.objectContaining({ code: 'GENERATION_OPTIONS_UNSUPPORTED' }));
    expect(submit).not.toHaveBeenCalled();
});
test('native Continue forwards its trimmed additional instruction', () => {
    const submit = jest.fn();
    regenerateCommittedReply({ mode: 'continue', messages: [{ message_id: 'assistant-a' }], identity, submit,
        options: { quiet_prompt: ' Keep it brief. ', quietToLoud: true } });
    expect(submit).toHaveBeenCalledWith({ source: 'continue', mode: 'continue',
        targetMessageId: 'assistant-a', instruction: 'Keep it brief.' });
});
test('the public Generate entry dispatches regeneration before browser prompt composition or mutation', () => {
    const source=fs.readFileSync(new URL('../public/script.js',import.meta.url),'utf8');
    const start=source.indexOf('export async function Generate('),branch=source.indexOf('return regenerateCommittedReply(',start);
    expect(branch).toBeGreaterThan(start);expect(branch).toBeLessThan(source.indexOf("console.log('Generate entered')",start));
    const menu=source.slice(source.indexOf("id == 'option_regenerate'"),source.indexOf("id == 'option_impersonate'"));
    expect(menu).not.toContain('regenerateGroup');expect(menu).not.toContain('is_send_press = true');expect(menu).toContain("await Generate('regenerate'");
});
