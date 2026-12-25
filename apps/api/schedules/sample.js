/**
 * 固定样例：用于测试、接口联调和演示。
 * 时间未带时区时按北京时间理解；dueAt 也可以直接传 UTC ISO。
 */
export const sampleScheduleInput = {
  now: '2027-02-08T08:00',
  week: '2027-02-08',
  assignments: [
    {
      id: 'a-softeng',
      course: '软件工程',
      title: '实验二',
      dueAt: '2027-02-12T15:30',
      deliverable: '实验报告与源代码',
      status: 'confirmed',
    },
    {
      id: 'a-db',
      course: '数据库',
      title: '课程设计',
      dueAt: '2027-02-10T23:59',
      deliverable: '设计文档',
      status: 'confirmed',
    },
  ],
  tasks: [
    {
      id: 't-db-design',
      assignmentId: 'a-db',
      title: '数据库设计',
      estimateMin: 120,
      risk: 'high',
    },
    {
      id: 't-a-report',
      assignmentId: 'a-softeng',
      title: '撰写实验报告',
      estimateMin: 180,
      risk: 'normal',
    },
    {
      id: 't-b-code',
      assignmentId: 'a-softeng',
      title: '整理源代码',
      estimateMin: 60,
      risk: 'low',
    },
  ],
  availability: [
    {
      id: 's1',
      start: '2027-02-08T09:00',
      end: '2027-02-08T12:00',
      confidence: 'confirmed',
      source: 'timetable',
      kind: 'block',
    },
    {
      id: 's2',
      start: '2027-02-08T14:00',
      end: '2027-02-08T16:00',
      confidence: 'inferred',
      source: 'calendar',
      kind: 'block',
    },
    {
      id: 's3',
      start: '2027-02-09T09:00',
      end: '2027-02-09T11:00',
      confidence: 'unknown',
      source: 'self',
      kind: 'fragment',
    },
    {
      id: 's4',
      start: '2027-02-11T09:00',
      end: '2027-02-11T11:00',
      confidence: 'confirmed',
      source: 'self',
      kind: 'block',
    },
  ],
  blocked: [
    {
      start: '2027-02-08T10:30',
      end: '2027-02-08T11:00',
      reason: '课程：数据库系统',
    },
  ],
  preferences: {
    minChunk: 15,
    maxChunk: 120,
    bufferRatio: 0.2,
  },
}

export function cloneSampleInput() {
  return structuredClone(sampleScheduleInput)
}
