import type { ExtractType } from './dsl'

export type FieldNameLang = 'zh' | 'en'

type Concept = {
  key: string
  zh: string
  en: string
  aliases: readonly string[]
}

// Specific concepts come before broad ones; phrase matches always outrank
// single-token matches. Aliases cover class/id/itemprop naming plus common
// Chinese labels found next to fields.
const CONCEPTS: readonly Concept[] = [
  {
    key: 'tags',
    zh: '标签',
    en: 'Tags',
    aliases: ['tag', 'tags', 'label', 'labels', 'badge', 'badges', 'chip', 'chips', 'keyword', 'keywords', '标签', '关键词', '话题'],
  },
  {
    key: 'author',
    zh: '作者',
    en: 'Author',
    aliases: ['author', 'authors', 'writer', 'byline', 'creator', 'posted-by', 'author-name', '作者', '作者名', '撰文', '文/图'],
  },
  {
    key: 'product_title',
    zh: '商品标题',
    en: 'ProductTitle',
    aliases: ['product-title', 'product_title', 'producttitle', 'goods-title', 'item-title', '商品标题', '宝贝标题'],
  },
  {
    key: 'book_title',
    zh: '书名',
    en: 'BookTitle',
    aliases: ['book-title', 'book_title', 'booktitle', 'book-name', '书名', '图书名称', '图书标题'],
  },
  {
    key: 'title',
    zh: '标题',
    en: 'Title',
    aliases: ['title', 'titles', 'headline', 'headlines', 'heading', 'headings', 'post-title', 'article-title', 'entry-title', 'news-title', '标题', '标题文字', '文章标题'],
  },
  {
    key: 'subtitle',
    zh: '副标题',
    en: 'Subtitle',
    aliases: ['subtitle', 'sub-title', 'subheading', 'sub-heading', 'subhead', '副标题', '子标题'],
  },
  {
    key: 'product_name',
    zh: '商品名称',
    en: 'ProductName',
    aliases: ['product-name', 'product_name', 'productname', 'goods-name', 'item-name', '商品名称', '商品名', '宝贝名称'],
  },
  {
    key: 'username',
    zh: '用户名',
    en: 'Username',
    aliases: ['username', 'user-name', 'user_name', 'userid', 'nickname', 'nick', 'handle', 'screen-name', 'account', '用户名', '昵称', '账号', '博主', 'up主'],
  },
  {
    key: 'name',
    zh: '名称',
    en: 'Name',
    aliases: ['name', 'names', 'fullname', 'full-name', 'full_name', 'caption', '名称', '名字', '姓名'],
  },
  {
    key: 'original_price',
    zh: '原价',
    en: 'OriginalPrice',
    aliases: ['original-price', 'original_price', 'originalprice', 'list-price', 'regular-price', 'market-price', 'msrp', 'strike-price', '原价', '市场价', '划线价', '吊牌价'],
  },
  {
    key: 'unit_price',
    zh: '单价',
    en: 'UnitPrice',
    aliases: ['unit-price', 'unit_price', 'unitprice', 'price-per-unit', '单价', '每件价格'],
  },
  {
    key: 'price',
    zh: '价格',
    en: 'Price',
    aliases: ['price', 'prices', 'sale-price', 'sale_price', 'current-price', 'final-price', 'offer-price', '售价', '价格', '现价', '特价', '活动价', '价格区间'],
  },
  {
    key: 'discount',
    zh: '折扣',
    en: 'Discount',
    aliases: ['discount', 'discount-rate', 'discount-percent', 'off', 'saving', 'savings', 'rebate', '折扣', '优惠', '立减', '省', '满减'],
  },
  {
    key: 'coupon',
    zh: '优惠券',
    en: 'Coupon',
    aliases: ['coupon', 'coupons', 'promo-code', 'coupon-code', 'discount-code', '优惠券', '代金券', '券'],
  },
  {
    key: 'currency',
    zh: '货币',
    en: 'Currency',
    aliases: ['currency', 'currencies', 'currency-code', '币种', '货币'],
  },
  {
    key: 'stock_status',
    zh: '库存状态',
    en: 'StockStatus',
    aliases: ['stock-status', 'stock_status', 'availability', 'availability-status', 'inventory-status', 'instock', 'out-of-stock', '库存状态', '有货', '无货', '现货状态'],
  },
  {
    key: 'stock',
    zh: '库存',
    en: 'Stock',
    aliases: ['stock', 'inventory', 'stock-qty', 'stock-level', 'inventory-qty', '库存', '存货', '现货'],
  },
  {
    key: 'sku',
    zh: 'SKU',
    en: 'SKU',
    aliases: ['sku', 'item-number', 'product-sku', 'style-number', 'model-number', '货号', '款号', '商品编号'],
  },
  {
    key: 'code',
    zh: '编码',
    en: 'Code',
    aliases: ['code', 'product-code', 'item-code', 'barcode', 'ean', 'upc', '编码', '代码', '条码', '条形码'],
  },
  {
    key: 'brand',
    zh: '品牌',
    en: 'Brand',
    aliases: ['brand', 'brands', 'brand-name', 'manufacturer', 'maker', '品牌', '厂商', '制造商'],
  },
  {
    key: 'subcategory',
    zh: '子分类',
    en: 'Subcategory',
    aliases: ['subcategory', 'sub-category', 'sub_category', '二级分类', '子分类'],
  },
  {
    key: 'category',
    zh: '分类',
    en: 'Category',
    aliases: ['category', 'categories', 'cat', 'breadcrumb', 'breadcrumbs', 'classification', '分类', '类别', '品类'],
  },
  {
    key: 'section',
    zh: '栏目',
    en: 'Section',
    aliases: ['section', 'column', 'channel', 'section-name', '栏目', '板块', '频道'],
  },
  {
    key: 'rating',
    zh: '评分',
    en: 'Rating',
    aliases: ['rating', 'rate', 'score', 'stars', 'star-rating', 'average-rating', 'review-rating', 'user-rating', '评分', '星级', '得分', '好评率'],
  },
  {
    key: 'review_count',
    zh: '评论数',
    en: 'ReviewCount',
    aliases: ['review-count', 'review_count', 'reviewcount', 'reviews-count', 'comment-count', 'comments-count', 'num-reviews', 'reply-count', '评论数', '评价数', '评论数量', '回复数'],
  },
  {
    key: 'review',
    zh: '评论',
    en: 'Review',
    aliases: ['review', 'reviews', 'comment', 'comments', 'review-text', 'comment-text', 'reply', 'replies', '评论', '评价', '留言', '回复', '评论内容'],
  },
  {
    key: 'reviewer',
    zh: '评论者',
    en: 'Reviewer',
    aliases: ['reviewer', 'reviewer-name', 'comment-author', 'commenter', '买家', '评论者', '评论人', '评价人'],
  },
  {
    key: 'sales_count',
    zh: '销量',
    en: 'SalesCount',
    aliases: ['sales', 'sold', 'sales-count', 'sales_count', 'sold-count', 'order-count', 'orders', '月销', '销量', '已售', '成交', '成交数'],
  },
  {
    key: 'likes',
    zh: '点赞数',
    en: 'Likes',
    aliases: ['like', 'likes', 'like-count', 'likes-count', 'upvotes', 'upvote-count', 'favorites', 'fav-count', '收藏数', '点赞数', '点赞', '喜欢', '赞'],
  },
  {
    key: 'votes',
    zh: '票数',
    en: 'Votes',
    aliases: ['vote', 'votes', 'vote-count', '票数', '投票数', '支持数'],
  },
  {
    key: 'followers',
    zh: '粉丝数',
    en: 'Followers',
    aliases: ['followers', 'follower-count', 'fans', 'subscribers', 'subscriber-count', '粉丝数', '粉丝', '关注者', '订阅数'],
  },
  {
    key: 'following',
    zh: '关注数',
    en: 'Following',
    aliases: ['following', 'following-count', '关注数', '关注'],
  },
  {
    key: 'shares',
    zh: '分享数',
    en: 'Shares',
    aliases: ['shares', 'share-count', 'reposts', 'repost-count', '转发数', '分享数'],
  },
  {
    key: 'views',
    zh: '浏览量',
    en: 'Views',
    aliases: ['views', 'view-count', 'views-count', 'read-count', '阅读量', '浏览量', '播放量', '观看数'],
  },
  {
    key: 'visits',
    zh: '访问量',
    en: 'Visits',
    aliases: ['visits', 'visit-count', 'hits', 'pageviews', '访问量', '访问次数'],
  },
  {
    key: 'downloads',
    zh: '下载量',
    en: 'Downloads',
    aliases: ['downloads', 'download-count', 'downloads-count', '下载量', '下载次数'],
  },
  {
    key: 'quantity',
    zh: '数量',
    en: 'Quantity',
    aliases: ['qty', 'quantity', 'count', 'item-count', 'num', 'number', '数量', '件数', '数目'],
  },
  {
    key: 'color',
    zh: '颜色',
    en: 'Color',
    aliases: ['color', 'colors', 'colour', 'colour-name', 'color-name', '颜色', '色号', '色彩'],
  },
  {
    key: 'size',
    zh: '尺码',
    en: 'Size',
    aliases: ['size', 'sizes', 'size-name', '尺码', '码数', '大小'],
  },
  {
    key: 'dimensions',
    zh: '尺寸',
    en: 'Dimensions',
    aliases: ['dimension', 'dimensions', 'width', 'height', 'depth', 'length', '规格尺寸', '尺寸', '长宽高'],
  },
  {
    key: 'material',
    zh: '材质',
    en: 'Material',
    aliases: ['material', 'materials', 'fabric', 'composition', '材质', '面料', '材料', '成分'],
  },
  {
    key: 'weight',
    zh: '重量',
    en: 'Weight',
    aliases: ['weight', 'net-weight', 'gross-weight', '重量', '净重', '毛重'],
  },
  {
    key: 'model',
    zh: '型号',
    en: 'Model',
    aliases: ['model', 'model-no', 'model-number', '型号', '机型'],
  },
  {
    key: 'spec',
    zh: '规格',
    en: 'Specs',
    aliases: ['spec', 'specs', 'specification', 'specifications', 'attributes', 'params', 'parameters', '规格', '参数', '配置'],
  },
  {
    key: 'shipping',
    zh: '运费',
    en: 'Shipping',
    aliases: ['shipping', 'shipping-fee', 'delivery-fee', 'freight', '运费', '邮费', '配送费'],
  },
  {
    key: 'delivery',
    zh: '配送',
    en: 'Delivery',
    aliases: ['delivery', 'shipping-method', 'shipping-info', 'delivery-time', '配送', '物流', '配送方式', '发货'],
  },
  {
    key: 'promotion',
    zh: '活动',
    en: 'Promotion',
    aliases: ['promotion', 'promo', 'offer', 'deal', 'flash-sale', '活动', '促销', '优惠活动'],
  },
  {
    key: 'warranty',
    zh: '保修',
    en: 'Warranty',
    aliases: ['warranty', 'guarantee', 'service', '保修', '质保', '售后'],
  },
  {
    key: 'seller',
    zh: '商家',
    en: 'Seller',
    aliases: ['seller', 'seller-name', 'shop-name', 'store-name', 'merchant', 'merchant-name', '商家', '卖家', '店铺名称', '商家名称'],
  },
  {
    key: 'shop',
    zh: '店铺',
    en: 'Shop',
    aliases: ['shop', 'store', 'vendor', 'store-info', '店铺', '商店'],
  },
  {
    key: 'company',
    zh: '公司',
    en: 'Company',
    aliases: ['company', 'company-name', 'employer', 'organization', 'org', 'corporation', 'firm', '公司', '企业', '单位', '公司名称'],
  },
  {
    key: 'job_title',
    zh: '职位',
    en: 'JobTitle',
    aliases: ['job-title', 'job_title', 'jobtitle', 'position', 'position-name', 'occupation', 'job', '职位', '岗位', '招聘职位'],
  },
  {
    key: 'salary',
    zh: '薪资',
    en: 'Salary',
    aliases: ['salary', 'pay', 'compensation', 'wage', 'income', 'salary-range', '薪资', '工资', '薪酬', '待遇', '月薪', '年薪'],
  },
  {
    key: 'experience',
    zh: '经验',
    en: 'Experience',
    aliases: ['experience', 'experience-required', 'work-experience', '经验', '工作经验', '年限'],
  },
  {
    key: 'education',
    zh: '学历',
    en: 'Education',
    aliases: ['education', 'degree', 'qualification', '学历', '学位', '文凭'],
  },
  {
    key: 'job_type',
    zh: '工作类型',
    en: 'JobType',
    aliases: ['job-type', 'job_type', 'employment-type', 'work-type', '工作类型', '工作性质'],
  },
  {
    key: 'benefits',
    zh: '福利',
    en: 'Benefits',
    aliases: ['benefits', 'welfare', 'perks', '福利', '福利待遇'],
  },
  {
    key: 'recruiter',
    zh: '招聘人',
    en: 'Recruiter',
    aliases: ['recruiter', 'hiring-manager', 'contact-person', '招聘人', '招聘专员', '联系人'],
  },
  {
    key: 'deadline',
    zh: '截止日期',
    en: 'Deadline',
    aliases: ['deadline', 'apply-deadline', 'expiry-date', 'closing-date', '截止日期', '有效期'],
  },
  {
    key: 'publish_date',
    zh: '发布时间',
    en: 'PublishDate',
    aliases: ['publish-date', 'publish_date', 'publishdate', 'published', 'published-at', 'pubdate', 'post-date', 'article-date', 'published-time', '发布日期', '发布时间', '发表于'],
  },
  {
    key: 'update_date',
    zh: '更新时间',
    en: 'UpdateDate',
    aliases: ['update-date', 'update_date', 'updated', 'updated-at', 'modified', 'last-modified', '更新时间', '修改时间'],
  },
  {
    key: 'create_date',
    zh: '创建时间',
    en: 'CreateDate',
    aliases: ['create-date', 'create_date', 'created', 'created-at', '创建时间'],
  },
  {
    key: 'date',
    zh: '日期',
    en: 'Date',
    aliases: ['date', 'day', 'calendar', '日期', '日子'],
  },
  {
    key: 'time',
    zh: '时间',
    en: 'Time',
    aliases: ['time', 'datetime', 'timestamp', 'time-ago', '时间', '时刻'],
  },
  {
    key: 'address',
    zh: '地址',
    en: 'Address',
    aliases: ['address', 'street', 'street-address', 'full-address', 'addr', '地址', '详细地址'],
  },
  {
    key: 'location',
    zh: '地点',
    en: 'Location',
    aliases: ['location', 'place', 'spot', '地点', '位置', '所在地'],
  },
  {
    key: 'city',
    zh: '城市',
    en: 'City',
    aliases: ['city', 'town', '城市', '市'],
  },
  {
    key: 'province',
    zh: '省份',
    en: 'Province',
    aliases: ['province', '省份', '省'],
  },
  {
    key: 'region',
    zh: '地区',
    en: 'Region',
    aliases: ['region', 'district', 'zone', 'area-region', '地区', '区域', '区县'],
  },
  {
    key: 'country',
    zh: '国家',
    en: 'Country',
    aliases: ['country', 'nation', '国家'],
  },
  {
    key: 'postal_code',
    zh: '邮编',
    en: 'PostalCode',
    aliases: ['postcode', 'postal-code', 'postal_code', 'postalcode', 'zip', 'zip-code', 'zipcode', '邮编', '邮政编码'],
  },
  {
    key: 'coordinates',
    zh: '坐标',
    en: 'Coordinates',
    aliases: ['coordinates', 'coordinate', 'latitude', 'longitude', 'lat', 'lng', '坐标', '经纬度'],
  },
  {
    key: 'property_type',
    zh: '房源类型',
    en: 'PropertyType',
    aliases: ['property-type', 'house-type', 'listing-type', '房源类型', '物业类型', '房屋类型'],
  },
  {
    key: 'layout',
    zh: '户型',
    en: 'Layout',
    aliases: ['layout', 'floor-plan', 'rooms', 'bedrooms', 'baths', 'bathrooms', '户型', '房型', '几室几厅', '卧室'],
  },
  {
    key: 'area',
    zh: '面积',
    en: 'Area',
    aliases: ['area', 'floor-area', 'size-area', 'square-meters', 'sqft', '面积', '建筑面积', '使用面积'],
  },
  {
    key: 'floor',
    zh: '楼层',
    en: 'Floor',
    aliases: ['floor', 'floor-number', 'floors', '楼层', '所在楼层', '总楼层'],
  },
  {
    key: 'orientation',
    zh: '朝向',
    en: 'Orientation',
    aliases: ['orientation', 'facing', 'direction', '朝向', '方向', '座向'],
  },
  {
    key: 'year_built',
    zh: '建造年份',
    en: 'YearBuilt',
    aliases: ['year-built', 'built-year', 'construction-year', '建成年份', '建造年代', '建筑年代'],
  },
  {
    key: 'community',
    zh: '小区',
    en: 'Community',
    aliases: ['community', 'complex', 'neighborhood', 'estate', '小区', '楼盘', '社区'],
  },
  {
    key: 'agent',
    zh: '经纪人',
    en: 'Agent',
    aliases: ['agent', 'agent-name', 'broker', 'realtor', '经纪人', '中介', '置业顾问'],
  },
  {
    key: 'email',
    zh: '邮箱',
    en: 'Email',
    aliases: ['email', 'e-mail', 'mail', 'email-address', '邮箱', '电子邮箱', '邮件'],
  },
  {
    key: 'phone',
    zh: '电话',
    en: 'Phone',
    aliases: ['phone', 'tel', 'telephone', 'mobile', 'cell', 'contact-phone', 'phone-number', 'mobile-phone', '电话', '联系电话', '手机', '手机号', '手机号码', '电话号码'],
  },
  {
    key: 'fax',
    zh: '传真',
    en: 'Fax',
    aliases: ['fax', '传真'],
  },
  {
    key: 'contact',
    zh: '联系方式',
    en: 'Contact',
    aliases: ['contact', 'contact-info', 'contact-details', '联系方式', '联系信息'],
  },
  {
    key: 'link',
    zh: '链接',
    en: 'Link',
    aliases: ['link', 'links', 'url', 'uri', 'href', 'website', 'web', 'permalink', 'detail-url', 'detail-link', '链接', '网址', '详情链接', '原文链接'],
  },
  {
    key: 'avatar',
    zh: '头像',
    en: 'Avatar',
    aliases: ['avatar', 'profile-pic', 'profile-image', 'userpic', 'user-avatar', '头像'],
  },
  {
    key: 'cover',
    zh: '封面',
    en: 'Cover',
    aliases: ['cover', 'cover-image', 'hero', 'featured-image', 'banner', '封面', '头图'],
  },
  {
    key: 'image_alt',
    zh: '图片描述',
    en: 'ImageAlt',
    aliases: ['alt', 'alt-text', 'image-alt', 'img-alt', '图片描述', '替代文本'],
  },
  {
    key: 'image',
    zh: '图片',
    en: 'Image',
    aliases: ['image', 'images', 'img', 'photo', 'photos', 'picture', 'pic', 'thumbnail', 'thumb', 'gallery', 'lazy-image', 'main-image', '主图', '图片', '图像', '照片', '缩略图'],
  },
  {
    key: 'description',
    zh: '描述',
    en: 'Description',
    aliases: ['description', 'desc', 'describe', '描述', '说明'],
  },
  {
    key: 'content',
    zh: '内容',
    en: 'Content',
    aliases: ['content', 'body', 'article-body', 'post-content', 'entry-content', 'main-content', '正文', '内容', '全文', '文章内容'],
  },
  {
    key: 'text',
    zh: '文本',
    en: 'Text',
    aliases: ['text', 'text-content', 'text-body', 'plain-text', '文本', '文字'],
  },
  {
    key: 'summary',
    zh: '摘要',
    en: 'Summary',
    aliases: ['summary', 'excerpt', 'intro', 'abstract', 'lead', 'teaser', '摘要', '简介', '导语', '内容简介'],
  },
  {
    key: 'quote',
    zh: '引言',
    en: 'Quote',
    aliases: ['quote', 'quotes', 'blockquote', '引言', '引用', '名言'],
  },
  {
    key: 'reading_time',
    zh: '阅读时长',
    en: 'ReadingTime',
    aliases: ['reading-time', 'read-time', 'reading-duration', '阅读时长', '阅读时间'],
  },
  {
    key: 'word_count',
    zh: '字数',
    en: 'WordCount',
    aliases: ['word-count', 'wordcount', 'words', '字数', '词数'],
  },
  {
    key: 'publisher',
    zh: '出版社',
    en: 'Publisher',
    aliases: ['publisher', 'publishing-house', 'press', '出版社', '出版商', '出版机构'],
  },
  {
    key: 'isbn',
    zh: 'ISBN',
    en: 'ISBN',
    aliases: ['isbn', 'issn', '书号'],
  },
  {
    key: 'doi',
    zh: 'DOI',
    en: 'DOI',
    aliases: ['doi', 'citation-doi'],
  },
  {
    key: 'edition',
    zh: '版次',
    en: 'Edition',
    aliases: ['edition', 'printing', 'print-run', '版次', '印次'],
  },
  {
    key: 'pages',
    zh: '页数',
    en: 'Pages',
    aliases: ['pages', 'page-count', 'pages-count', 'page-number', '页数', '页码'],
  },
  {
    key: 'duration',
    zh: '时长',
    en: 'Duration',
    aliases: ['duration', 'length', 'runtime', 'run-time', '时长', '片长', '播放时长'],
  },
  {
    key: 'format',
    zh: '格式',
    en: 'Format',
    aliases: ['format', 'file-type', 'file-format', 'extension', '格式', '文件类型'],
  },
  {
    key: 'file_size',
    zh: '文件大小',
    en: 'FileSize',
    aliases: ['file-size', 'file_size', 'filesize', '文件大小', '文件尺寸'],
  },
  {
    key: 'version',
    zh: '版本',
    en: 'Version',
    aliases: ['version', 'release', 'release-version', '版本', '版本号'],
  },
  {
    key: 'language',
    zh: '语言',
    en: 'Language',
    aliases: ['language', 'lang', 'locale', '语言', '语种'],
  },
  {
    key: 'bio',
    zh: '个人简介',
    en: 'Bio',
    aliases: ['bio', 'biography', 'profile-bio', 'signature', '个人简介', '个性签名', '签名'],
  },
  {
    key: 'verified',
    zh: '认证',
    en: 'Verified',
    aliases: ['verified', 'verified-badge', '认证', '认证状态'],
  },
  {
    key: 'platform',
    zh: '平台',
    en: 'Platform',
    aliases: ['platform', 'site', 'network', '平台', '站点'],
  },
  {
    key: 'mentions',
    zh: '提及数',
    en: 'Mentions',
    aliases: ['mentions', 'mention-count', '提及数', '被提及'],
  },
  {
    key: 'source',
    zh: '来源',
    en: 'Source',
    aliases: ['source', 'origin', 'copyright', '出处', '来源', '转载'],
  },
  {
    key: 'id',
    zh: 'ID',
    en: 'ID',
    aliases: ['id', 'uid', 'item-id', 'product-id', 'user-id', 'post-id', '编号', 'ID'],
  },
  {
    key: 'serial',
    zh: '序号',
    en: 'Serial',
    aliases: ['serial', 'serial-number', 'index', 'seq', 'sequence', 'no', '序号', '行号', '流水号'],
  },
  {
    key: 'status',
    zh: '状态',
    en: 'Status',
    aliases: ['status', 'state', 'condition', '状态'],
  },
  {
    key: 'type',
    zh: '类型',
    en: 'Type',
    aliases: ['type', 'kind', 'form', '类型', '种类'],
  },
  {
    key: 'level',
    zh: '等级',
    en: 'Level',
    aliases: ['level', 'grade', 'rank-tier', '等级', '级别', '层级'],
  },
  {
    key: 'difficulty',
    zh: '难度',
    en: 'Difficulty',
    aliases: ['difficulty', 'difficulty-level', '难度'],
  },
  {
    key: 'percentage',
    zh: '百分比',
    en: 'Percentage',
    aliases: ['percentage', 'percent', 'ratio', '百分比', '占比', '比例'],
  },
  {
    key: 'progress',
    zh: '进度',
    en: 'Progress',
    aliases: ['progress', 'completion', 'progress-percent', '进度', '完成度'],
  },
  {
    key: 'points',
    zh: '积分',
    en: 'Points',
    aliases: ['points', 'point', 'credits', '积分', '点数'],
  },
  {
    key: 'rank',
    zh: '排名',
    en: 'Rank',
    aliases: ['rank', 'ranking', 'rank-position', '排名', '排行'],
  },
  {
    key: 'question',
    zh: '问题',
    en: 'Question',
    aliases: ['question', 'question-text', '问题', '提问', '题目'],
  },
  {
    key: 'answer',
    zh: '回答',
    en: 'Answer',
    aliases: ['answer', 'answers', 'answer-text', '回答', '答案', '解答'],
  },
  {
    key: 'remark',
    zh: '备注',
    en: 'Remark',
    aliases: ['remark', 'remarks', 'note', 'notes', 'memo', '备注', '说明文字'],
  },
  {
    key: 'ingredients',
    zh: '配料',
    en: 'Ingredients',
    aliases: ['ingredients', 'ingredient', '配料', '原料', '食材'],
  },
  {
    key: 'calories',
    zh: '热量',
    en: 'Calories',
    aliases: ['calories', 'calorie', 'energy', 'kcal', '热量', '卡路里', '能量'],
  },
  {
    key: 'servings',
    zh: '份量',
    en: 'Servings',
    aliases: ['servings', 'serving-size', 'portion', '份量', '分量', '几人份'],
  },
  {
    key: 'cooking_time',
    zh: '烹饪时间',
    en: 'CookingTime',
    aliases: ['cook-time', 'cooking-time', 'prep-time', '烹饪时间', '制作时间', '准备时间'],
  },
  {
    key: 'age',
    zh: '年龄',
    en: 'Age',
    aliases: ['age', '年龄'],
  },
  {
    key: 'gender',
    zh: '性别',
    en: 'Gender',
    aliases: ['gender', 'sex', '性别'],
  },
  {
    key: 'birthday',
    zh: '生日',
    en: 'Birthday',
    aliases: ['birthday', 'birth-date', 'date-of-birth', '生日', '出生日期'],
  },
  {
    key: 'nationality',
    zh: '国籍',
    en: 'Nationality',
    aliases: ['nationality', 'citizenship', '国籍'],
  },
  {
    key: 'ip',
    zh: 'IP',
    en: 'IP',
    aliases: ['ip', 'ip-address', 'ip地址'],
  },
  {
    key: 'filename',
    zh: '文件名',
    en: 'FileName',
    aliases: ['filename', 'file-name', '文件名'],
  },
  {
    key: 'path',
    zh: '路径',
    en: 'Path',
    aliases: ['path', 'file-path', '路径', '文件路径'],
  },
  {
    key: 'domain',
    zh: '域名',
    en: 'Domain',
    aliases: ['domain', 'hostname', 'host', 'domain-name', '域名', '主机'],
  },
  {
    key: 'chapter',
    zh: '章节',
    en: 'Chapter',
    aliases: ['chapter', 'chapter-name', '章节', '章节目录'],
  },
  {
    key: 'episode',
    zh: '集数',
    en: 'Episode',
    aliases: ['episode', 'episode-number', 'ep', '集数', '第几集'],
  },
  {
    key: 'product',
    zh: '商品',
    en: 'Product',
    aliases: ['product', 'products', 'goods', 'product-item', '商品', '产品', '宝贝'],
  },
]

const CONCEPT_BY_KEY = new Map<string, Concept>()
const CONCEPT_RANK = new Map<string, number>()
const ALIAS_TO_CONCEPT = new Map<string, Concept>()
const TOKEN_TO_CONCEPT = new Map<string, Concept>()

const GENERIC_TOKENS = new Set([
  'div', 'span', 'section', 'article', 'main', 'body', 'html', 'header', 'footer', 'nav', 'aside',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'row', 'col',
  'column', 'wrap', 'wrapper', 'container', 'inner', 'outer', 'box', 'block', 'group', 'list',
  'item', 'items', 'cell', 'card', 'panel', 'value', 'values', 'data', 'info', 'detail',
  'details', 'meta', 'entry', 'post', 'page', 'single', 'active', 'selected', 'hidden',
  'visible', 'clearfix', 'js', 'btn', 'button', 'icon', 'links', 'anchor', 'a',
])

const LABEL_STOPWORDS = new Set([
  'by', 'in', 'on', 'at', 'of', 'to', 'from', 'for', 'with', 'and', 'or', 'the', 'a', 'an',
  'this', 'that', 'these', 'those', 'more', 'less', 'read', 'view', 'see', 'click', 'here',
  'share', 'login', 'signin', 'signup', 'log', 'about', 'via', 'ago', 'next', 'previous',
  'prev', 'home', 'menu', 'search', 'submit', 'send', 'cancel', 'close', 'open', 'toggle',
  'show', 'hide',
])

function tokenize(raw: string | null | undefined): string[] {
  if (!raw) return []
  return String(raw)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])([\u4e00-\u9fff])/g, '$1 $2')
    .replace(/([\u4e00-\u9fff])([A-Za-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter(Boolean)
}

function compactKey(raw: string): string {
  return tokenize(raw).join('')
}

CONCEPTS.forEach((concept, index) => {
  CONCEPT_BY_KEY.set(concept.key, concept)
  CONCEPT_RANK.set(concept.key, index)
  const names = [concept.zh, concept.en, ...concept.aliases]
  for (const alias of names) {
    const lower = alias.trim().toLowerCase()
    if (!lower) continue
    if (!ALIAS_TO_CONCEPT.has(lower)) ALIAS_TO_CONCEPT.set(lower, concept)
    const words = tokenize(alias)
    if (words.length > 1) {
      const phrase = words.join(' ')
      if (!ALIAS_TO_CONCEPT.has(phrase)) ALIAS_TO_CONCEPT.set(phrase, concept)
      const compact = words.join('')
      if (!ALIAS_TO_CONCEPT.has(compact)) ALIAS_TO_CONCEPT.set(compact, concept)
    }
    if (words.length === 1 && !TOKEN_TO_CONCEPT.has(words[0]!)) {
      TOKEN_TO_CONCEPT.set(words[0]!, concept)
    }
  }
})

function nameOf(concept: Concept, lang: FieldNameLang): string {
  return lang === 'en' ? concept.en : concept.zh
}

function conceptFromRaw(raw: string, ignoreStopwords = false): Concept | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const lower = text.toLowerCase()
  const direct = ALIAS_TO_CONCEPT.get(lower) || ALIAS_TO_CONCEPT.get(lower.replace(/\s+/g, ' '))
  if (direct) return direct
  const words = tokenize(text)
  if (words.length === 0) return null
  const phrase = words.join(' ')
  const compact = words.join('')
  const exact = ALIAS_TO_CONCEPT.get(phrase) || ALIAS_TO_CONCEPT.get(compact)
  if (exact) return exact
  const filtered = ignoreStopwords ? words.filter(w => !LABEL_STOPWORDS.has(w)) : words
  if (!filtered.length) return null
  const filteredPhrase = filtered.join(' ')
  const filteredCompact = filtered.join('')
  const filteredExact = ALIAS_TO_CONCEPT.get(filteredPhrase) || ALIAS_TO_CONCEPT.get(filteredCompact)
  if (filteredExact) return filteredExact
  // Longest contiguous phrase inside a compound class/label.
  for (let n = Math.min(3, filtered.length); n >= 2; n--) {
    for (let i = 0; i + n <= filtered.length; i++) {
      const windowWords = filtered.slice(i, i + n)
      const found =
        ALIAS_TO_CONCEPT.get(windowWords.join(' ')) || ALIAS_TO_CONCEPT.get(windowWords.join(''))
      if (found) return found
    }
  }
  for (const word of filtered) {
    if (GENERIC_TOKENS.has(word)) continue
    const found = TOKEN_TO_CONCEPT.get(word)
    if (found) return found
  }
  return null
}

function bestConceptFromRawList(raws: readonly string[], ignoreStopwords = false): Concept | null {
  let best: Concept | null = null
  let bestRank = Number.POSITIVE_INFINITY
  for (const raw of raws) {
    const found = conceptFromRaw(raw, ignoreStopwords)
    if (!found) continue
    const rank = CONCEPT_RANK.get(found.key) ?? 9999
    if (rank < bestRank) {
      best = found
      bestRank = rank
    }
  }
  return best
}


function selectorMatches(selector: string): string[] {
  const matches: Array<{ index: number; value: string }> = []
  const patterns: RegExp[] = [
    /\.([A-Za-z_][A-Za-z0-9_-]*)/g,
    /#([A-Za-z_][A-Za-z0-9_-]*)/g,
    /@?(?:class|id|itemprop|name|data-testid|data-field|data-name)\s*=\s*["']([^"']+)["']/gi,
    /\[(?:class|id|itemprop|name|data-testid|data-field|data-name)[*^$|~]?=\s*["']([^"']+)["']/gi,
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(selector))) {
      const value = m[1]?.trim()
      if (value) matches.push({ index: m.index, value })
    }
  }
  matches.sort((a, b) => b.index - a.index)
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of matches) {
    if (seen.has(match.value)) continue
    seen.add(match.value)
    out.push(match.value)
  }
  return out
}

function conceptFromSelector(selector: string | null | undefined): Concept | null {
  if (!selector) return null
  for (const value of selectorMatches(selector)) {
    const words = tokenize(value).filter(w => !GENERIC_TOKENS.has(w))
    if (words.length === 0) continue
    const found = bestConceptFromRawList([value, words.join(' ')])
    if (found) return found
  }
  return null
}

function majorityMatch(vals: readonly string[], re: RegExp): boolean {
  const threshold = Math.max(1, Math.ceil(vals.length * 0.6))
  return vals.filter(v => re.test(v)).length >= threshold
}

function conceptFromValues(values: readonly string[] | null | undefined): Concept | null {
  if (!values || values.length === 0) return null
  const vals = values
    .map(v => String(v ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 30)
  if (vals.length === 0) return null
  const pick = (key: string): Concept | null => CONCEPT_BY_KEY.get(key) ?? null

  if (majorityMatch(vals, /^[^\s@]+@[^\s@]+\.[^\s@]+$/)) return pick('email')
  if (majorityMatch(vals, /^(?:https?:\/\/|www\.)\S+$/i)) return pick('link')
  if (
    majorityMatch(
      vals,
      /^(?:[¥￥$€£]\s*-?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:元|块|美元|USD|CNY|RMB|EUR|GBP|¥|￥|\$|€|£))$/i
    )
  ) {
    return pick('price')
  }
  if (majorityMatch(vals, /^-?\d{1,3}(?:\.\d+)?\s*%(?:\s*off)?$|^\d(?:\.\d)?\s*折$/i)) {
    if (majorityMatch(vals, /off|折|-\d/i)) return pick('discount')
    return pick('percentage')
  }
  if (
    majorityMatch(
      vals,
      /^(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}(?:日)?|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})$/i
    )
  ) {
    if (majorityMatch(vals, /\d{1,2}:\d{2}/)) return pick('time')
    return pick('date')
  }
  if (majorityMatch(vals, /^\d{1,2}:\d{2}(?::\d{2})?$|^\d+\s*(?:min|mins|minutes?|hours?|hrs?|sec|seconds?|分钟|小时|秒)$/i)) {
    return pick('duration')
  }
  if (majorityMatch(vals, /^\d{1,3}(?:[.,]\d{1,3})*\s*(?:B|KB|MB|GB|TB)$/i)) return pick('file_size')
  if (majorityMatch(vals, /^(?:\+?86[- ]?)?1[3-9]\d{9}$|^(?:0\d{2,3}[- ]?)?\d{7,8}(?:-\d{1,4})?$/)) {
    return pick('phone')
  }
  if (majorityMatch(vals, /^\d{6}$/)) return pick('postal_code')
  if (majorityMatch(vals, /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/)) {
    return pick('ip')
  }
  if (majorityMatch(vals, /^\d(?:\.\d+)?\s*(?:\/\s*\d(?:\.\d+)?|out of\s+5|star|stars|分|星)$/i)) {
    return pick('rating')
  }
  if (majorityMatch(vals, /^(?:in stock|out of stock|available|unavailable|有货|无货|现货|缺货)$/i)) {
    return pick('stock_status')
  }
  if (majorityMatch(vals, /^\d+(?:\.\d+)?\s*(?:kg|g|lb|lbs|oz|斤|公斤|千克|克|磅)$/i)) return pick('weight')
  if (majorityMatch(vals, /^\d+(?:\.\d+)?\s*(?:cm|mm|m|km|inch|inches|ft|feet|平方米|平米|m²|㎡)$/i)) {
    return pick('dimensions')
  }
  if (majorityMatch(vals, /^#[0-9a-f]{3,8}$/i)) return pick('color')
  if (majorityMatch(vals, /^#[\w\u4e00-\u9fff-]+$/)) return pick('tags')
  if (majorityMatch(vals, /^\s*(?:USD|CNY|RMB|EUR|GBP|JPY|HKD)\s*$/i)) return pick('currency')

  const multi = vals.filter(v => /[,，、;；|]/.test(v))
  if (multi.length >= Math.max(1, Math.ceil(vals.length * 0.5))) {
    const parts = multi
      .flatMap(v => v.split(/[,，、;；|]/))
      .map(s => s.trim())
      .filter(Boolean)
    if (
      parts.length >= 3 &&
      parts.every(p => p.length <= 30 && p.split(/\s+/).length <= 4 && !/[。！？!?]/.test(p))
    ) {
      return pick('tags')
    }
  }
  if (majorityMatch(vals, /^(?:\d{1,3}[- ]?)?\d{2,4}\s*(?:days?|hours?|mins?|minutes?)\s+ago$|^\d+\s*(?:天|小时|分钟|秒)前$|^昨天|^今天|^刚刚$/i)) {
    return pick('time')
  }
  return null
}

export function inferSmartNameFromValues(
  values: readonly string[] | null | undefined,
  lang: FieldNameLang = 'zh'
): string {
  const concept = conceptFromValues(values)
  return concept ? nameOf(concept, lang) : ''
}

export function isGenericAutoFieldName(name: string | null | undefined): boolean {
  const value = String(name ?? '').trim()
  return !value || /^(?:字段|Field)\d+(?:_(?:文本|链接|Text|Link))?$/i.test(value)
}

const WEAK_SELECTOR_KEYS = new Set(['text', 'content', 'name', 'quote'])

export function suggestSmartFieldName(input: {
  selector?: string | null
  extractType?: ExtractType | string | null
  values?: readonly string[] | null
  attribute?: string | null
  lang?: FieldNameLang
}): string {
  const lang: FieldNameLang = input.lang === 'en' ? 'en' : 'zh'
  const extract = String(input.extractType ?? '')
  const selectorConcept = conceptFromSelector(input.selector)
  const valueConcept = conceptFromValues(input.values)
  const attributeConcept = input.attribute
    ? conceptFromRaw(String(input.attribute).replace(/^data-/, ''), false)
    : null
  let concept: Concept | null = selectorConcept
  if (valueConcept && (!selectorConcept || WEAK_SELECTOR_KEYS.has(selectorConcept.key))) {
    concept = valueConcept
  }
  if (!concept) concept = attributeConcept
  if (concept) {
    const base = nameOf(concept, lang)
    if (extract === 'ExtractHref' && concept.key !== 'link' && !/_链接$|_Link$/i.test(base)) {
      return `${base}${lang === 'en' ? '_Link' : '_链接'}`.slice(0, 40)
    }
    return base
  }
  if (extract === 'ExtractSrc') return lang === 'en' ? 'Image' : '图片'
  if (extract === 'ExtractHref') return lang === 'en' ? 'Link' : '链接'
  if (extract === 'ExtractHtml' || extract === 'ExtractOuterHtml') return 'HTML'
  return ''
}

function localizeGenericName(name: string, lang: FieldNameLang): string {
  const zhMatch = name.match(/^字段(\d+)(?:_(文本|链接))?$/)
  if (zhMatch) {
    if (lang === 'zh') return name
    const suffix = zhMatch[2] === '文本' ? '_Text' : zhMatch[2] === '链接' ? '_Link' : ''
    return `Field${zhMatch[1]}${suffix}`
  }
  const enMatch = name.match(/^Field(\d+)(?:_(Text|Link))?$/i)
  if (enMatch) {
    if (lang === 'en') return `Field${enMatch[1]}${enMatch[2] ? `_${enMatch[2]}` : ''}`
    const suffix = enMatch[2]?.toLowerCase() === 'text' ? '_文本' : enMatch[2]?.toLowerCase() === 'link' ? '_链接' : ''
    return `字段${enMatch[1]}${suffix}`
  }
  return ''
}

export function localizeFieldName(name: string | null | undefined, lang: FieldNameLang): string {
  const raw = String(name ?? '').trim()
  if (!raw) return ''
  const generic = localizeGenericName(raw, lang)
  if (generic) return generic

  // Preserve anchor/link suffixes while translating the semantic stem.
  const suffixMatch = raw.match(/^(.+?)(?:_?链接|_?Link)$/i)
  if (suffixMatch) {
    const stem = suffixMatch[1]!
    const translatedStem = localizeFieldName(stem, lang)
    const suffix = lang === 'en' ? '_Link' : '_链接'
    return `${translatedStem}${suffix}`
  }

  const numericMatch = raw.match(/^(.+?)(\d+)$/)
  const stem = numericMatch ? numericMatch[1]! : raw
  const number = numericMatch ? numericMatch[2]! : ''

  const lower = stem.toLowerCase()
  let concept =
    ALIAS_TO_CONCEPT.get(lower) ||
    ALIAS_TO_CONCEPT.get(compactKey(stem)) ||
    conceptFromRaw(stem, false)
  if (!concept) {
    const words = tokenize(stem).filter(w => !GENERIC_TOKENS.has(w) && !LABEL_STOPWORDS.has(w))
    if (words.length > 0) {
      concept = bestConceptFromRawList([stem, words.join(' ')])
    }
  }
  if (!concept) return raw
  const localized = nameOf(concept, lang)
  if (lang === 'en' && stem && /^[a-z]/.test(stem) && concept.key === 'tags' && /s$/i.test(stem)) {
    return `${localized}${number}`
  }
  return `${localized}${number}`
}

export function localizePickedFieldName(
  rawName: string | null | undefined,
  lang: FieldNameLang,
  opts?: {
    selector?: string | null
    extractType?: ExtractType | string | null
    attribute?: string | null
    values?: readonly string[] | null
  }
): string {
  const name = String(rawName ?? '').trim()
  if (!name) {
    const suggestion = suggestSmartFieldName({ ...opts, lang })
    return suggestion || (lang === 'en' ? 'Field' : '字段')
  }
  if (isGenericAutoFieldName(name)) {
    const suggestion = suggestSmartFieldName({ ...opts, lang })
    if (suggestion) return suggestion
    return localizeFieldName(name, lang) || name
  }
  const hasCjk = /[\u4e00-\u9fff]/.test(name)
  if (lang === 'zh' && hasCjk) return name
  if (lang === 'en' && !hasCjk) return name
  const translated = localizeFieldName(name, lang)
  if (lang === 'en' && /[\u4e00-\u9fff]/.test(translated)) {
    const suggestion = suggestSmartFieldName({ ...opts, lang })
    if (suggestion && suggestion !== name) return suggestion
  }
  if (lang === 'zh' && translated === name && !hasCjk) {
    const suggestion = suggestSmartFieldName({ ...opts, lang })
    if (suggestion) return suggestion
  }
  return translated || name
}

export function uniqueSmartFieldName(base: string, existingNames: readonly string[]): string {
  const clean = base.trim().slice(0, 36)
  if (!clean) return ''
  const used = new Set(existingNames.map(n => n.toLowerCase()))
  let out = clean
  let seq = 2
  while (used.has(out.toLowerCase())) out = `${clean}${seq++}`.slice(0, 40)
  return out
}

const LANG_STORAGE_KEY = 'opensilk.fieldNameLang'

export function readStoredFieldNameLang(): FieldNameLang {
  try {
    const value = window.localStorage.getItem(LANG_STORAGE_KEY)
    return value === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

export function storeFieldNameLang(lang: FieldNameLang): void {
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, lang)
  } catch {
    // Language preference is cosmetic; storage failures fall back to in-memory state.
  }
}