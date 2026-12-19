const cron = require('node-cron');
const { isForexWeekend } = require('../utils/marketHours');
const { expireVipUsers } = require('../database/users');
const { scanMarket } = require('./autoSignals');
const { monitorTrades } = require('./tradeMonitor');
const { monitorCopilotTrades } = require('./tradeCopilotScaled');
const { monitorOpportunityRadar } = require('./opportunityRadar');
const { runOpportunityTeaser } = require('./opportunityTeaser');
const { collectShadowOpportunities } = require('./shadowOpportunityCollector');
const { monitorShadowTrades } = require('./shadowTradeEngine');
const { runPersonalizedAlerts } = require('./personalizedAlerts');
const { ensureOpenTradesAnnounced } = require('./vipTradeEntryGuard');
const { checkEconomicNews } = require('./newsService');
const { checkUpcomingNewsReliable } = require('./reliableUpcomingNews');
const { refreshDailyNewsBrief } = require('./dailyNewsBriefService');
const { runGoldZoneAutoAlerts } = require('./goldZoneAutoAlerts');
const { scoreOpenSignals, runSilentEvaluation } = require('./signalRecord');

let scanRunning=false, newsRunning=false, newsBriefRefreshRunning=false, monitorRunning=false;
let copilotMonitorRunning=false, radarMonitorRunning=false, opportunityTeaserRunning=false, shadowSystemRunning=false;
let vipEntryGuardRunning=false, goldZoneAlertRunning=false;
let signalScoringRunning=false;
let silentEvalRunning=false;

function envEnabled(name, fallback=false) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return ['1','true','yes','on'].includes(String(raw).trim().toLowerCase());
}

function startScheduler(bot) {
  console.log('⏰ Scheduler started');
  ensureOpenTradesAnnounced(bot).catch(err=>console.log('❌ VIP ENTRY GUARD INIT:',err.message));
  cron.schedule('*/10 * * * * *',async()=>{if(vipEntryGuardRunning)return;vipEntryGuardRunning=true;try{await ensureOpenTradesAnnounced(bot);}catch(err){console.log('❌ VIP ENTRY GUARD:',err.message);}finally{vipEntryGuardRunning=false;}});

  cron.schedule('*/5 * * * *',async()=>{if(newsRunning){console.log('⚠️ Previous news check still running');return;}newsRunning=true;console.log('📰 Checking economic news...');try{const results=await Promise.allSettled([checkEconomicNews(bot),checkUpcomingNewsReliable(bot)]);const labels=['release','upcoming'];results.forEach((r,i)=>{if(r.status==='rejected')console.log(`❌ News ${labels[i]} path error:`,r.reason?.message||r.reason);});console.log('✅ News check finished');}catch(err){console.log('❌ News error:',err.message);}finally{newsRunning=false;}});
  cron.schedule('*/10 * * * *',async()=>{if(newsBriefRefreshRunning){console.log('⚠️ Previous daily news brief refresh still running');return;}newsBriefRefreshRunning=true;try{await refreshDailyNewsBrief(bot);}catch(err){console.log('❌ Daily news brief refresh error:',err.message);}finally{newsBriefRefreshRunning=false;}});
  cron.schedule('5 * * * *',async()=>{try{const expiredUsers=expireVipUsers();if(expiredUsers.length>0){console.log(`✅ Expired VIP users: ${expiredUsers.length}`);for(const user of expiredUsers){try{await bot.telegram.sendMessage(user.telegram_id,'⏰ انتهى اشتراك VIP الخاص بك.\n\nيمكنك التجديد من خلال:\n💎 /vip');}catch(e){console.log('VIP message error:',e.message);}}}}catch(err){console.log('❌ VIP expiration error:',err.message);}});

  // Gold Zone Radar is independent from legacy live strategies.
  // It only alerts VIP users when price reaches a qualified multi-timeframe zone.
  cron.schedule('*/2 * * * *',async()=>{if(isForexWeekend())return;if(goldZoneAlertRunning){console.log('⚠️ Previous Gold Zone Radar scan still running - skipped');return;}goldZoneAlertRunning=true;try{await runGoldZoneAutoAlerts(bot);}catch(err){console.log('❌ Gold Zone Radar scheduler:',err.message);}finally{goldZoneAlertRunning=false;}});

  // Legacy Gold Auto Scalper stays OFF unless explicitly enabled in the environment.
  // This prevents old live strategies from sending trades while launch validation is focused
  // on the newer Gold Zone Radar / opportunity stack.
  if (envEnabled('ENABLE_LEGACY_GOLD_SCALPER', false)) {
    console.log('⚡ Legacy Gold Auto Scalper ENABLED by environment');
    cron.schedule('* * * * *',async()=>{if(isForexWeekend()){console.log('🌙 Weekend: Gold Auto Scalper paused');return;}if(scanRunning){console.log('⚠️ Previous Gold Scalper scan still running - skipped');return;}scanRunning=true;const startTime=Date.now();console.log('⚡ AUTO GOLD SCALPER SCAN');try{await scanMarket(bot);console.log(`✅ Gold Scalper scan finished in ${((Date.now()-startTime)/1000).toFixed(1)}s`);}catch(err){console.log('❌ Gold Scalper scan error:',err.message);}finally{scanRunning=false;}});
  } else {
    console.log('⏸️ Legacy Gold Auto Scalper disabled (ENABLE_LEGACY_GOLD_SCALPER=false)');
  }

  let smartAlertRunning=false;
  cron.schedule('*/5 * * * *',async()=>{if(smartAlertRunning){console.log('⚠️ Previous Smart Scanner Alert still running - skipped');return;}smartAlertRunning=true;console.log('🚨 PERSONALIZED SMART ALERT TRIGGERED');try{await runPersonalizedAlerts(bot);console.log('✅ Smart Scanner Alert finished');}catch(err){console.log('❌ Smart Scanner Alert error:',err.message);}finally{smartAlertRunning=false;}});
  cron.schedule('*/10 * * * * *',async()=>{if(isForexWeekend())return;if(monitorRunning){console.log('⚠️ Previous trade monitor still running - skipped');return;}monitorRunning=true;console.log('🔎 Checking open trades...');try{await monitorTrades(bot);console.log('✅ Trade monitor finished');}catch(err){console.log('❌ Trade monitor error:',err.message);}finally{monitorRunning=false;}});
  cron.schedule('*/2 * * * *',async()=>{if(shadowSystemRunning){console.log('👻 Previous Shadow Engine cycle still running - skipped');return;}shadowSystemRunning=true;try{const created=await collectShadowOpportunities();await monitorShadowTrades();if(created>0)console.log(`👻 Shadow Engine: ${created} new opportunity(s)`);}catch(error){console.log('❌ Shadow Decision Engine:',error.message);}finally{shadowSystemRunning=false;}});
  cron.schedule('*/2 * * * *',async()=>{if(opportunityTeaserRunning)return;opportunityTeaserRunning=true;try{await runOpportunityTeaser(bot);}catch(error){console.log('❌ Public Opportunity Teaser:',error.message);}finally{opportunityTeaserRunning=false;}});
  cron.schedule('*/2 * * * *',async()=>{if(radarMonitorRunning){console.log('⚠️ Previous Opportunity Radar monitor still running - skipped');return;}radarMonitorRunning=true;try{await monitorOpportunityRadar(bot);}catch(error){console.log('❌ Opportunity Radar monitor:',error.message);}finally{radarMonitorRunning=false;}});
  // Silent evaluation: every 30 minutes while gold is open, run the same candidate
  // logic the trade buttons use and record what it would have produced. Measurement
  // only - this pass never sends anything to anyone.
  cron.schedule('*/30 * * * *',async()=>{if(silentEvalRunning){console.log('⚠️ Previous silent evaluation still running - skipped');return;}silentEvalRunning=true;try{await runSilentEvaluation();}catch(err){console.log('❌ Silent evaluation:',err.message);}finally{silentEvalRunning=false;}});

  // Signal record: follow every open signal against live price and close it on
  // what price actually did. Measurement only - it never sends anything.
  cron.schedule('*/3 * * * *',async()=>{if(signalScoringRunning){console.log('⚠️ Previous signal scoring still running - skipped');return;}signalScoringRunning=true;try{const r=await scoreOpenSignals();if(r.closed)console.log(`📒 SIGNAL LOG CYCLE | closed=${r.closed} open=${r.open}`);}catch(err){console.log('❌ Signal log scoring:',err.message);}finally{signalScoringRunning=false;}});
  cron.schedule('*/30 * * * * *',async()=>{if(isForexWeekend())return;if(copilotMonitorRunning){console.log('⚠️ Previous Copilot monitor still running - skipped');return;}copilotMonitorRunning=true;try{await monitorCopilotTrades(bot);}catch(error){console.log('❌ Trade Copilot monitor error:',error.message);}finally{copilotMonitorRunning=false;}});
}
module.exports=startScheduler;
