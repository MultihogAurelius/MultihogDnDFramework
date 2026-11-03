import {expect,test} from '@jest/globals';
import {canSwipeMessage} from '../public/scripts/message-swipe-policy.js';
const base={position:3,lastPosition:3,editPosition:-1,editing:false,message:{message_id:'immutable-id',swipes:['first','second']}};
test('only latest-message arrows can generate a new swipe',()=>{expect(canSwipeMessage(base)).toBe(true);expect(canSwipeMessage({...base,position:1})).toBe(false);});
test('historical picker can select existing alternatives but cannot generate new ones',()=>{expect(canSwipeMessage({...base,position:1,allowHistorical:true})).toBe(true);expect(canSwipeMessage({...base,position:1,allowHistorical:true,message:{swipes:['only']}})).toBe(false);});
test.each([{editing:true},{editPosition:3},{position:-1},{position:4},{message:null},{message:{is_user:true,swipes:['a','b']}},{message:{extra:{isSmallSys:true}}},{message:{extra:{swipeable:false}}}])('preserves edit and message eligibility restrictions: %j',change=>{expect(canSwipeMessage({...base,allowHistorical:true,...change})).toBe(false);});
