import { sendEmail } from "../providers/sendgrid";

export type EmailMessage = {
  to: string;
  from: string;
  subject: string;
  body: string;
};

export type EmailClient = {
  send(message: EmailMessage): Promise<void>;
};

export const sendgridEmailClient: EmailClient = {
  async send(message) {
    const response = await sendEmail(message);

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`SendGrid failed with status ${response.statusCode}`);
    }
  },
};
