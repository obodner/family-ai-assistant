import {setGlobalOptions} from "firebase-functions";

setGlobalOptions({maxInstances: 10});

export {
  assistantApi,
  dailySubscriptionsDateCheck,
  onFamilyMemberRemoved,
  processAssistantTurnTask,
  processGmailResearchJobTask,
  processReceiptBatchTask,
  processResearchJobTask,
  processRoutineRunTask,
  processSubscriptionSyncTask,
  routineSchedulerTick,
} from "./handlers/assistantPortal.js";
