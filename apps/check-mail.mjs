import { createQQMail } from './api/mail.js'

const mailer = createQQMail()
if (!mailer) {
  console.error('请在仓库根目录 .env 填写 QQ_SMTP_USER 和 QQ_SMTP_AUTH_CODE。')
  process.exitCode = 1
} else {
  try {
    await mailer.verify()
    console.log('QQ SMTP 连接和认证通过。未发送邮件，请在个人中心验证收件。')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
