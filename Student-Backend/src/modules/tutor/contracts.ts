import { z } from 'zod'
import { teachingArtifactSchema } from '../learning-evidence/contracts.js'
const id=z.string().min(1).max(100)
export const startSchema=z.strictObject({commandId:id,questionId:id})
export const operationSchema=z.strictObject({commandId:id,expectedSeq:z.number().int().nonnegative(),
  contentVersion:z.string().regex(/^[a-f0-9]{64}$/),entry:z.enum(['hint','qa','interpret']),
  message:z.string().trim().min(1).max(2000),parentOperationId:id.optional(),
  reply:z.strictObject({interrupt_id:id,version:z.number().int().positive(),reply_id:id,
    action:z.enum(['answer','cancel']),text:z.string().min(1).max(2000).optional()}).optional(),
}).refine(v=>Boolean(v.reply)===Boolean(v.parentOperationId),'Reply requires parent operation')
export const backendResultSchema=z.strictObject({
  status:z.enum(['accepted','running','waiting','completed','failed','cancelled','interrupted','budget_exhausted']),
  operationId:id.optional(),code:z.string().optional(),artifact:teachingArtifactSchema.optional(),
  interrupt:z.strictObject({interrupt_id:id,version:z.number().int(),expires_at:z.number()}).optional(),
  progress:z.strictObject({stage:z.string().min(1).max(64),label:z.string().min(1).max(160)}).optional(),
  modelRequests:z.number().int().optional(),toolCalls:z.number().int().optional(),
  interpretation:z.strictObject({explanation:z.string(),sourceEventIds:z.array(z.string()),hasHypothesis:z.boolean()}).optional(),
  hypothesis:z.unknown().optional(),
}).superRefine((v,ctx)=>{
  if(v.status==='waiting' && (!v.artifact || !v.interrupt || v.artifact.kind!=='question'))ctx.addIssue({code:'custom',message:'Invalid waiting output'})
  if(v.status==='completed' && !v.artifact && !v.interpretation)ctx.addIssue({code:'custom',message:'Missing output'})
})
export const disputeSchema=z.strictObject({commandId:id,inferenceId:id,expectedRevision:z.number().int().positive(),
  explanation:z.string().trim().min(1).max(1000)})
