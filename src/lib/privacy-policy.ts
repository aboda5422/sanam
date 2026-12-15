/** إصدار سياسة الخصوصية المعتمد لتوثيق الموافقة (نظام حماية البيانات الشخصية). */
export const PRIVACY_POLICY_VERSION = "2026-12-15";

export type PrivacySection = {
  id: string;
  ar: { title: string; body: string[] };
  en: { title: string; body: string[] };
};

export const PRIVACY_UPDATED_AR = "15 ديسمبر 2026";
export const PRIVACY_UPDATED_EN = "15 December 2026";

export const PRIVACY_SECTIONS: PrivacySection[] = [
  {
    id: "controller",
    ar: {
      title: "جهة التحكم ونشاطها",
      body: [
        "جهة التحكم في بياناتك الشخصية هي شركة المركز التجاري الشامل (السجل التجاري 7001888937)، المشغّلة لمتجر وتطبيق وموقع «سنام سوبر ماركت» على sanam.sa وstore.sanam.sa. الخدمة متجر إلكتروني لتوصيل البقالة والمنتجات اليومية من فروع المتجر في مكة المكرمة والرياض داخل المملكة.",
        "الفئة المستهدفة هم العملاء الذين يتسوقون عبر الويب أو التطبيق، والزائرون الذين يكملون طلباً كضيف عند السماح بذلك. النص العربي لهذه السياسة هو المرجع عند أي اختلاف مع الترجمة.",
      ],
    },
    en: {
      title: "Controller and activity",
      body: [
        "The controller of your personal data is Al Markaz Al Tejari Al Shamil Co. (CR 7001888937), which operates the Sanam Supermarket store, app, and website at sanam.sa and store.sanam.sa. The service is an online grocery store delivering daily products from branches in Makkah and Riyadh in the Kingdom.",
        "It is intended for customers shopping on the web or app, and for guests who complete an order when guest checkout is allowed. The Arabic text of this policy governs if it differs from the translation.",
      ],
    },
  },
  {
    id: "updates",
    ar: {
      title: "تاريخ التحديث وسجله",
      body: [
        "آخر تحديث لهذه السياسة: 15 ديسمبر 2026.",
        "15 ديسمبر 2026: إعادة صياغة السياسة وفق نظام حماية البيانات الشخصية، مع بيان فئات البيانات الفعلية في سنام، والمسوغات، والمشاركة، والاحتفاظ، والحقوق، وموافقة الرسائل التسويقية الاختيارية، وتوثيق موافقة إنشاء الحساب وتحديث السياسة.",
        "قبل ذلك: كانت السياسة تعرض وصفاً مختصراً للجمع والاستخدام والحماية وحقوق التعديل والحذف دون إصدار موثّق للموافقة.",
      ],
    },
    en: {
      title: "Update date and history",
      body: [
        "This policy was last updated on 15 December 2026.",
        "15 December 2026: the policy was rewritten against the Personal Data Protection Law, stating the actual data categories used by Sanam, legal bases, sharing, retention, rights, optional marketing consent, and recording of signup and policy-update consent.",
        "Before that date, the policy gave a short description of collection, use, protection, and the rights to correct or delete data, without a versioned consent record.",
      ],
    },
  },
  {
    id: "data",
    ar: {
      title: "البيانات التي نجمعها",
      body: [
        "بيانات الحساب لإنشاء الحساب: الاسم، والبريد الإلكتروني، وكلمة المرور. رقم الجوال اختياري عند التسجيل ويُطلب عادةً عند إتمام الطلب. يمكن أيضاً الدخول عبر Google أو Apple، وعندها نستلم المعرّف والاسم والبريد الذي يوفّره مزوّد الدخول.",
        "بيانات الملف: الاسم الظاهر، والجوال، والبريد للتواصل، والمدينة والعنوان النصي إن أدخلتهما، ورقم الهوية إن أدخلته اختيارياً، وتفضيلات الحساب، وحالة حساب الضيف إن وُجدت.",
        "عناوين التوصيل: التسمية، والعنوان النصي، والعنوان الوطني عند إدخاله، وإحداثيات الموقع عند تحديدها على الخريطة.",
        "الطلبات والفواتير: أصناف السلة والكميات والأسعار، ورسوم التوصيل، وطريقة الدفع، وحالة الطلب والدفع، ورقم الطلب، وملاحظات العميل، وفرع التنفيذ، والاسم والجوال الظاهران على الطلب.",
        "الدفع: لا نحفظ رقم البطاقة ولا رمزها. تُدخل بيانات البطاقة لدى بوابة الدفع (مثل Moyasar). نحفظ معرّف العملية أو الفاتورة، والمبلغ، والحالة، وربطها بالطلب.",
        "الدعم والشكاوى: نوع الطلب (شكوى أو استفسار أو إرجاع)، ونص الرسالة، والصور المرفقة إن وُجدت، وربطها بطلب إن اخترته.",
        "المساعد الذكي عند استخدامه: نص المحادثة والسياق اللازم للإجابة، وقد يشمل منتجات السلة أو الفرع إن كانت جزءاً من السؤال.",
        "الجهاز والسجلات: رمز إشعارات الجهاز عند تفعيله (FCM)، ونوع المنصة، وسجلات تقنية لازمة لأمن الحساب ومنع الإساءة، وملفات تعريف الارتباط أو التخزين المحلي للجلسة واللغة والسلة والفرع المختار، ومعرّف جلسة لتتبع الصفحات داخلياً عند تفعيله.",
        "القياس والتحليلات: قد نستخدم أدوات قياس مثل Google Analytics لفهم استخدام المتجر وتحسينه. هذا لا يُشترط لإتمام الطلب، ويمكن ربط بعض الرسائل التسويقية بموافقة منفصلة.",
        "بيانات الزائر عند الشراء كضيف: الاسم والجوال والعنوان اللازمان لإتمام الطلب فقط، دون إنشاء حساب دائم إلا إذا سجّلت لاحقاً.",
      ],
    },
    en: {
      title: "Data we collect",
      body: [
        "Account data to create an account: name, email, and password. Mobile number is optional at signup and is usually required when completing an order. You may also sign in with Google or Apple; we then receive the identifier, name, and email provided by that sign-in provider.",
        "Profile data: display name, mobile number, contact email, city and text address if entered, national ID number if you optionally enter it, account preferences, and guest-account status if applicable.",
        "Delivery addresses: label, text address, national address when entered, and map coordinates when set.",
        "Orders and invoices: basket items, quantities and prices, delivery fee, payment method, order and payment status, order number, customer notes, fulfilment branch, and the name and phone shown on the order.",
        "Payment: we do not store card numbers or security codes. Card details are entered with the payment provider (such as Moyasar). We store the transaction or invoice identifier, amount, status, and the link to the order.",
        "Support and complaints: request type (complaint, inquiry, or return), message text, attached images if any, and a link to an order if you choose one.",
        "Smart assistant when used: conversation text and context needed to answer, which may include basket products or branch if part of the question.",
        "Device and logs: device notification token when enabled (FCM), platform type, technical logs needed for account security and abuse prevention, cookies or local storage for session, language, cart, and selected branch, and a session id for internal page tracking when enabled.",
        "Measurement and analytics: we may use measurement tools such as Google Analytics to understand and improve store use. This is not required to complete an order, and some marketing messages depend on separate consent.",
        "Guest checkout data: name, mobile, and address needed to complete the order only, without a permanent account unless you later register.",
      ],
    },
  },
  {
    id: "methods",
    ar: {
      title: "طرق الجمع والإلزام",
      body: [
        "نجمع البيانات مباشرة عندما تدخلها في النماذج، أو تضيف عنواناً، أو تؤكد طلباً، أو توافق على إذن الجهاز، أو تسجّل عبر مزوّد دخول خارجي.",
        "نجمع بعض البيانات بطريقة غير مباشرة من استخدام الخدمة: حالة الطلب، وسجلات الأمان، والتخزين المحلي للسلة والجلسة، وقياس الصفحات عند تفعيله.",
        "إنشاء الحساب يتطلب الاسم والبريد وكلمة المرور وموافقتك على هذه السياسة وشروط الاستخدام. الموقع والإشعارات اختيارية عبر إذن الجهاز ويمكن رفضها. رفض الموقع قد يحد من حساب رسوم التوصيل بدقة لكنه لا يمنع التسوق عند توفر بدائل العنوان.",
        "الرسائل التسويقية والعروض الاختيارية لا تُرسل إلا بموافقة منفصلة يمكنك سحبها من الإعدادات أو رابط إلغاء الاشتراك، ولا تُشترط لإنشاء الحساب أو إتمام الطلب.",
      ],
    },
    en: {
      title: "How data is collected, and what is required",
      body: [
        "We collect data directly when you enter it in forms, add an address, confirm an order, allow a device permission, or sign in with an external provider.",
        "Some data is collected indirectly from use of the service: order status, security logs, local storage for the cart and session, and page measurement when enabled.",
        "Creating an account requires name, email, password, and your acceptance of this policy and the terms of use. Location and notifications are optional through device permission and can be refused. Refusing location may limit precise delivery-fee calculation but does not block shopping when address alternatives exist.",
        "Optional marketing messages and offers are not sent without a separate consent you can withdraw in Settings or via unsubscribe, and are not required to create an account or complete an order.",
      ],
    },
  },
  {
    id: "purposes",
    ar: {
      title: "الأغراض والمسوغات النظامية",
      body: [
        "تنفيذ الخدمة التي تكون طرفاً فيها: إنشاء الحساب، وعرض المنتجات، ومعالجة الطلبات والتوصيل، والدفع، والدعم، والإشعارات المرتبطة بالطلب.",
        "موافقتك: الرسائل التسويقية والعروض الاختيارية، وأي معالجة اختيارية لا تلزم لتقديم الخدمة الأساسية. يمكنك العدول في أي وقت دون أثر على مشروعية المعالجة السابقة أو على معالجة لها مسوغ آخر.",
        "التزام نظامي: الفوترة الضريبية عند الاقتضاء، والإفصاح للجهة المختصة عند طلب نظامي صحيح، والاحتفاظ بما يلزم لإثبات معاملة أو التزام محاسبي.",
        "مصلحة مشروعة لجهة التحكم: أمن الحساب، ومنع الاحتيال وإساءة الاستخدام، وتشغيل المتجر وتحسينه، بما لا يتعارض مع حقوقك. لا نستخدم هذا المسوغ لإرسال تسويق دون موافقة.",
      ],
    },
    en: {
      title: "Purposes and legal bases",
      body: [
        "Performance of the service you are party to: account creation, product display, order and delivery processing, payment, support, and order-related notifications.",
        "Your consent: optional marketing messages and offers, and any optional processing not required for the core service. You may withdraw at any time without affecting processing that was lawful before withdrawal or that has another legal basis.",
        "Legal obligation: tax invoicing when applicable, disclosure to a competent authority on a valid legal request, and retention needed to evidence a transaction or accounting duty.",
        "Legitimate interest of the controller: account security, fraud and abuse prevention, and operating and improving the store, where this does not conflict with your rights. We do not use this basis to send marketing without consent.",
      ],
    },
  },
  {
    id: "use",
    ar: {
      title: "كيف نعالج البيانات",
      body: [
        "نستخدم بيانات الحساب لتمكين الدخول وإدارة ملفك وطلباتك.",
        "نستخدم العنوان والموقع المسموح به لحساب رسوم التوصيل وتنفيذ التسليم وتوجيه الطلب للفرع المناسب (مكة أو الرياض).",
        "نُظهر حالة الطلب للمندوب والفرع وفرق التجهيز والكاشير بالقدر اللازم للتنفيذ، ونرسل إشعارات الطلب وفق تفضيلاتك وإذن الجهاز.",
        "يستخدم فريق مخوّل بيانات الطلبات والدعم والمدفوعات للتشغيل والمراجعة ومنع المخالفة.",
      ],
    },
    en: {
      title: "How we process data",
      body: [
        "We use account data to enable sign-in and manage your profile and orders.",
        "We use the address and permitted location to calculate delivery fees, fulfil delivery, and route the order to the right branch (Makkah or Riyadh).",
        "Order status is shown to the driver, branch, preparers, and cashier as needed for fulfilment, and we send order notifications according to your preferences and device permission.",
        "Authorized staff use order, support, and payment data for operations, review, and preventing violations.",
      ],
    },
  },
  {
    id: "sharing",
    ar: {
      title: "مشاركة البيانات والإفصاح عنها",
      body: [
        "لا نبيع بياناتك الشخصية.",
        "يطلع المندوب وفرق الفرع على ما يلزم لتنفيذ الطلب: الاسم، والجوال، والعنوان، ومحتوى الطلب.",
        "نستعين بجهات معالجة بالحد الأدنى اللازم: استضافة الحساب والبيانات (مثل Supabase)، وتخزين الصور، وبوابة الدفع (مثل Moyasar)، وإرسال البريد التشغيلي (مثل Resend)، والإشعارات (مثل Firebase)، وخدمات الخرائط والتحقق من الروبوت عند استخدامها، والمساعد الذكي عند تفعيله، وأدوات القياس عند تفعيلها.",
        "قد نفصح عن بيانات للجهة المختصة إذا وُجد طلب نظامي، وبالقدر اللازم لذلك الطلب.",
        "قد تتم معالجة بعض البيانات خارج المملكة لدى مزودي الخدمة المذكورين. لا نجزم في هذه السياسة بمنطقة استضافة لم تُثبت في إعداد التشغيل المنشور.",
      ],
    },
    en: {
      title: "Sharing and disclosure",
      body: [
        "We do not sell your personal data.",
        "The driver and branch teams see what is needed to fulfil the order: name, mobile, address, and order contents.",
        "We use processors limited to what each purpose needs: account and data hosting (such as Supabase), image storage, the payment gateway (such as Moyasar), operational email (such as Resend), notifications (such as Firebase), map and bot-verification services when used, the smart assistant when enabled, and measurement tools when enabled.",
        "We may disclose data to a competent authority when there is a legal request, limited to what that request requires.",
        "Some data may be processed outside the Kingdom by the providers mentioned. This policy does not state a hosting region that is not established in the published operating configuration.",
      ],
    },
  },
  {
    id: "storage",
    ar: {
      title: "التخزين والحماية",
      body: [
        "تُحفظ بيانات الخدمة لدى مزودي استضافة سحابية، وتُحفظ بعض التفضيلات والسلة على جهازك.",
        "يكون الاتصال بالتطبيق والموقع مشفراً أثناء النقل. يقتصر الوصول الإداري على المخوّلين لأغراض التشغيل والدعم والمراجعة.",
        "لا ندّعي شهادة حماية أو مستوى تشفير إضافياً غير قائم في الخدمة.",
      ],
    },
    en: {
      title: "Storage and protection",
      body: [
        "Service data is kept with cloud hosting providers, and some preferences and the cart stay on your device.",
        "The connection to the app and website is encrypted in transit. Administrative access is limited to authorized staff for operations, support, and review.",
        "We do not claim a security certification or an extra encryption level that the service does not have.",
      ],
    },
  },
  {
    id: "retention",
    ar: {
      title: "مدة الاحتفاظ والإتلاف",
      body: [
        "نحتفظ ببيانات الحساب والعناوين والطلبات ما دام الحساب قائماً ولتحقيق الغرض الذي جُمعت من أجله، مع ما يلزم للفواتير والنزاعات والالتزامات المحاسبية.",
        "عند حذف الحساب نحذف الحساب وبياناته المرتبطة التي تخصه قدر الإمكان، مع حجب بيانات التعريف في سجلات الطلبات عند الحاجة. قد يبقى بعد الحذف ما يلزم لنزاع قائم أو التزام نظامي أو محاسبي، مثل معرّفات الدفع وحالة الفاتورة، بعد فك ارتباطها بهويتك عندما يسمح تنظيم السجلات.",
        "بعد انتهاء الحاجة، يكون الإتلاف بحذف السجلات أو بإزالة ما يحدد صاحبها عندما يلزم الإبقاء على سجل منزوع الهوية.",
      ],
    },
    en: {
      title: "Retention and destruction",
      body: [
        "We keep account, address, and order data while the account exists and for the purpose it was collected, plus what is needed for invoices, disputes, and accounting duties.",
        "When an account is deleted, we delete the account and related data that belongs to it as far as possible, and redact identifying fields on order records when needed. What is needed for an open dispute or a legal or accounting duty may remain, such as payment identifiers and invoice status, after detachment from your identity where records allow.",
        "When the data is no longer needed, destruction is by deleting records or removing what identifies the person when a de-identified record must be kept.",
      ],
    },
  },
  {
    id: "rights",
    ar: {
      title: "حقوقك وكيفية ممارستها",
      body: [
        "لك حق العلم بكيفية جمع بياناتك ومعالجتها، وهذا ما توضحه هذه السياسة.",
        "لك حق الوصول إلى بياناتك، وتصحيحها أو تحديثها من صفحة الحساب والعناوين، أو بطلب عبر صفحة الشكاوى أو واتساب الدعم إذا تعذر التعديل من التطبيق.",
        "لك حق الحصول على نسخة مقروءة من بياناتك. يمكنك تنزيل نسخة من إعدادات الحساب، وتشمل ملفك وعناوينك وطلباتك وشكاواك وسجل موافقتك، دون كلمات المرور ودون بيانات مستخدم آخر.",
        "لك حق طلب إتلاف بياناتك التي انتهت الحاجة إليها. يمكن طلب حذف الحساب عبر صفحة الشكاوى أو قنوات الدعم، مع مراعاة ما يمنع الحذف مؤقتاً (مثل طلب أو شكوى مفتوحة) وما يلزم الإبقاء عليه.",
        "لك حق العدول عن موافقة الرسائل التسويقية من الإعدادات أو رابط إلغاء الاشتراك، وعن أذونات الجهاز من إعدادات الجهاز.",
        "لك حق تقديم شكوى إلى جهة التحكم، ثم إلى الهيئة السعودية للبيانات والذكاء الاصطناعي إذا لم تُعالج شكواك بما يرضيك، ولك المطالبة بالتعويض عن الضرر وفق النظام.",
        "نرد على طلبات الحقوق خلال ثلاثين يوماً من اكتمال الطلب والتحقق من هوية مقدمه. إذا احتجنا جهداً إضافياً غير معتاد أو تعددت الطلبات، يجوز التمديد ثلاثين يوماً إضافية بعد إشعارك بالسبب. لا نفرض رسماً لممارسة هذه الحقوق إلا حيث يسمح النظام.",
      ],
    },
    en: {
      title: "Your rights and how to use them",
      body: [
        "You have the right to know how your data is collected and processed. This policy explains that.",
        "You have the right to access your data, and to correct or update it from the account and addresses pages, or by contacting support via the complaints page or WhatsApp if the app cannot make the change.",
        "You have the right to a readable copy of your data. You can download a copy from account settings. It includes your profile, addresses, orders, complaints, and consent record, without passwords and without another user's data.",
        "You have the right to request destruction of data that is no longer needed. Account deletion can be requested via the complaints page or support channels, subject to what temporarily blocks deletion (such as an open order or complaint) and what must be kept.",
        "You have the right to withdraw marketing consent from Settings or an unsubscribe link, and device permissions from device settings.",
        "You have the right to complain to the controller, then to the Saudi Data and AI Authority if your complaint is not handled to your satisfaction, and to claim compensation for harm as provided by the law.",
        "We respond to rights requests within thirty days after the request is complete and the requester's identity is verified. If unusual extra effort is needed, or requests are repeated, the period may be extended by thirty more days after we tell you why. We do not charge for exercising these rights except where the law allows.",
      ],
    },
  },
  {
    id: "complaints",
    ar: {
      title: "الشكاوى والاعتراض",
      body: [
        "لتقديم طلب خصوصية أو شكوى أو اعتراض على المعالجة، استخدم صفحة الشكاوى داخل التطبيق أو تواصل عبر واتساب أو الاتصال على 0502291213، واذكر الطلب ووسيلة التحقق من حسابك.",
        "إذا لم تكن راضياً عن النتيجة، يمكنك تقديم شكوى إلى الهيئة السعودية للبيانات والذكاء الاصطناعي عبر sdaia.gov.sa أو منصة حوكمة البيانات الوطنية dgp.sdaia.gov.sa.",
      ],
    },
    en: {
      title: "Complaints and objections",
      body: [
        "To make a privacy request, complaint, or objection to processing, use the in-app complaints page or contact us on WhatsApp or by calling 0502291213, and state the request and a way to verify your account.",
        "If you are not satisfied with the outcome, you may complain to the Saudi Data and AI Authority through sdaia.gov.sa or the national data governance platform dgp.sdaia.gov.sa.",
      ],
    },
  },
  {
    id: "capacity",
    ar: {
      title: "الأهلية",
      body: [
        "إنشاء الحساب واستخدام الخدمة لمن يتمتع بالأهلية النظامية، أو لمن وافق وليّه عند الاقتضاء. لا نطلب تاريخ الميلاد لإنشاء الحساب.",
        "إذا علمنا أن بيانات جُمعت ممن لا يملك أهلية الموافقة دون المسوغ اللازم، نتوقف عن معالجتها ونحذفها عندما لا يبقى مسوغ للاحتفاظ بها.",
      ],
    },
    en: {
      title: "Legal capacity",
      body: [
        "An account may be created and the service used by a person with legal capacity, or by a person whose guardian has approved when required. We do not ask for a date of birth to create an account.",
        "If we learn that data was collected from a person who lacked capacity to consent, without the required basis, we stop processing it and delete it when no basis remains to keep it.",
      ],
    },
  },
  {
    id: "permissions",
    ar: {
      title: "أذونات الجهاز",
      body: [
        "الموقع يُطلب عند الحاجة لتحديد عنوان التوصيل أو حساب المسافة من الفرع. يمكن رفضه واستخدام العنوان النصي أو العنوان الوطني.",
        "الإشعارات تُطلب لإيصال تنبيهات حالة الطلب، ويمكن إيقافها من إعدادات الجهاز.",
        "الكاميرا قد تُطلب عند إرفاق صورة لشكوى أو عند ميزات أصلية مشابهة، ويمكن رفضها.",
      ],
    },
    en: {
      title: "Device permissions",
      body: [
        "Location is requested when needed to set a delivery address or calculate distance from the branch. You can refuse it and use a text or national address.",
        "Notifications are requested to deliver order-status alerts, and can be turned off in device settings.",
        "Camera may be requested when attaching an image to a complaint or similar native features, and can be refused.",
      ],
    },
  },
];
