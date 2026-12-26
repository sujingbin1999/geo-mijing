【收款码与联系方式二维码放置说明】

1. 把你的微信收款码保存为图片，命名为：
   pay_qr.png
   放在本目录（public/pay/pay_qr.png）。

2. （可选）把微信号二维码或公众号二维码保存为：
   contact_qr.png
   放在本目录（public/pay/contact_qr.png）。

3. 价格与微信号文字默认通过环境变量配置（无需改代码）：
   PRO_PRICE="29 元 / 180 天" PRO_CONTACT="你的微信号" DEMO_MODE=1 node server.js

重新部署后，「专业版」页面的对应位置会自动显示收款码图片。
未放置图片时，页面会显示友好的占位提示，不会出现破图。
