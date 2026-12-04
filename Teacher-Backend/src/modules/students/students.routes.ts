/** Legacy teacher feedback is read-only until a new fact contract is admitted. */
import type { FastifyInstance } from 'fastify'
import type { LearningEvidenceClient } from '../../integrations/learning-evidence/learning-evidence.client.js'
import { fail } from '../../common/http/envelope.js'
export async function studentsRoutes(app:FastifyInstance,_options:{now?:()=>Date;teacherId?:string;learningEvidenceClient?:LearningEvidenceClient}){
  app.post('/api/v1/teacher/students/:id/feedback',async(_,reply)=>
    reply.code(410).send(fail('TEACHER_FEEDBACK_RETIRED','旧教师反馈已停用；当前教师页面仅保留历史记录。')))
}
