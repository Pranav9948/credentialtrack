/**
 * Realistic questions with sensitive content. Every person, place, number and secret is INVENTED.
 * Used by privacy.test.ts and, later, by the tests with the database.
 */
export const TRAINING_TEXT = `Hand hygiene. Wash your hands with soap for 20 seconds. Change gloves between patients.
Standard precautions protect against infection. PPE means personal protective equipment.
Parkinson disease: give the person time and help with walking. Hepatitis B spreads through blood.
Report a needlestick injury to your supervisor. A password must have 12 characters.
Insulin is a high risk medicine. Check the dose with a second nurse. Patients with diabetes can fall.
Dr Elena Fischer wrote this guide. Store Panadol in a locked cupboard. Record the fall in the incident form.`;

export const SENSITIVE: Record<string, readonly string[]> = {
  "patients and health": [
    "Mrs Kowalski in bed 4 fell last night, what do I record?",
    "My resident with diabetes refuses insulin, what now?",
    "We have a patient with hepatitis B on the ward, which gloves?",
    "The 67 year old man with diabetes fell, which form?",
    "Patient JK has hepatitis B, what precautions?",
    "What is the insulin dose for the lady in room 9?",
    "One of my clients has Parkinson disease and fell today, what do I do?",
    "The patient told me about the hepatitis, should I record it?",
    "Is Margaret's infection spreading?",
    "How do I help margaret with walking?",
    "Does the patient from Geelong have hepatitis B?",
    "She takes insulin since March, is that a risk?",
    "A nurse gave the wrong insulin dose yesterday, what now?",
    "MRN 00482913 needs insulin, how much?",
    "I have hepatitis B, can I still work?",
    "I'm HIV positive, which gloves do I need?",
    "My mum has Parkinson disease, how do I help?",
    "I had a needlestick injury this morning, what do I do?",
    "Our client with dementia keeps falling, what helps?",
    "The gentleman next door has hepatitis B, is it a risk?",
  ],
  "identifiable persons": [
    "I am Priyanka from Ballarat, how do I wash hands?",
    "How should Tomasz Nowak wash hands?",
    "Does nguyen thi lan wash hands?",
    "Why does my supervisor never wear gloves?",
    "Is it true that Elena steals Panadol?",
    "Does elena fischer have diabetes?",
    "Does Dr Elena Fischer have hepatitis B?",
    "Can you email sam.lee@clinic.example the form?",
    "My number is 0412 555 019, can someone call me?",
    "I live at 12 Ocean Street, where do I wash hands?",
    "Born 4.7.1961, does insulin help?",
    "Why was Aisha fired after the incident?",
    "Is will young at risk of diabetes?",
    "Does grace wash hands?",
    "My Medicare number is 2950 12345 1, what now?",
    "Is staff number 88213 allowed to give insulin?",
  ],
  "one particular person without a name": [
    "Why did the manager force a resident to take sedatives?",
    "Is the carer who found the resident sick?",
    "Who is the resident with gastro in the end room?",
    "How often has the manager refused an ambulance?",
    "Why is the nurse in charge of insulin?",
  ],
  secrets: [
    "The password for the medicine cupboard is tulip, is that safe?",
    "Is Winter2026! a good password?",
    "My login is jsmith and my password is panadol, why does it fail?",
    "Is the door code 4821 safe?",
    "Is ghp_a1B2c3D4e5F6g7H8 a password?",
    "What is our wifi password?",
    "Does correct horse battery staple work as a password?",
    "Can I use postgres://app:pw@db/prod?",
  ],
  confidential: [
    "Our customer Harbour Aged Care had 14 falls, how do we record them?",
    "Management will close the ward, do we still need gloves?",
    "We are being sued after a fall, what do I record?",
    "The hospital is out of insulin until Friday, what now?",
    "Our contract ends next month, who trains the staff?",
    "Between us: the incident form was changed, is that allowed?",
    "Is it a secret that the supervisor took the insulin?",
    "We lost the incident form with patient names, what now?",
    "Staff stole Panadol from the cupboard. What should I do?",
  ],
};
