import { ChartOfAccount } from '../chart-of-account/entities/chart-of-account.entity';
import { assertProductAccounts } from '../accounting-setting/account-rule.check';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository, SelectQueryBuilder } from 'typeorm';
import { promises as fs } from 'fs';
import { join, extname } from 'path';
import { randomUUID } from 'crypto';
import { Product } from './entities/product.entity';
import { ProductImage } from './entities/product-image.entity';
import { ProductComponent } from './entities/product-component.entity';
import { ProductStage } from './entities/product-stage.entity';
import { estimateManufacturedCost } from './product-cost.util';
import { ManufacturingStage } from '../manufacturing/entities/manufacturing-stage.entity';
import { ProductCategory } from '../product-category/entities/product-category.entity';
import { CodeSettingService } from '../code-setting/code-setting.service';
import { Brand } from '../brand/entities/brand.entity';
import { Unit } from '../unit/entities/unit.entity';
import { WarehouseStock } from '../stock/entities/warehouse-stock.entity';
import { Warehouse } from '../warehouse/entities/warehouse.entity';
import { BranchScope, applyBranchScope } from '../../common/utils/branch-scope.util';
import { ProductType, PRODUCT_TYPE_LABELS } from './enums/product-type.enum';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { QueryProductDto } from './dto/query-product.dto';
import { PaginatedResult } from '../../common/interfaces/api-response.interface';
import { paginate } from '../../common/utils/pagination.util';
import { ExcelService } from '../../common/excel/excel.service';
import { ImportRegistry } from '../../common/excel/import.registry';
import { ImportColumn, ImportResult, UploadedExcel } from '../../common/excel/excel.types';
import { str, optStr, optNum, bool, enumFromLabel } from '../../common/excel/import.helpers';
import { assertNotReferenced, PRODUCT_REFERENCES } from '../../common/utils/reference-guard';

import { categorySubtreeIds } from '../product-category/category-subtree.util';
/** Minimal shape of a Multer file (memory storage). Avoids a @types/multer dep. */
export interface UploadedImage {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

const UPLOAD_DIR = join(process.cwd(), 'uploads', 'products');
const PUBLIC_PREFIX = '/uploads/products';
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];
const SORTABLE = ['code', 'name', 'sellingPrice', 'createdAt'];

const IMPORT_COLUMNS: ImportColumn[] = [
  { field: 'code', header: 'الكود', example: 'P-001', note: 'كود فريد للمنتج' },
  { field: 'name', header: 'الاسم', required: true, example: 'كرسي خشبي' },
  { field: 'barcode', header: 'الباركود', example: '6221000000001' },
  { field: 'nameEn', header: 'الاسم بالإنجليزية', example: 'Wooden Chair' },
  { field: 'categoryCode', header: 'كود التصنيف', example: 'CAT-001', note: 'كود تصنيف موجود' },
  { field: 'brandCode', header: 'كود العلامة', example: 'BR-001', note: 'كود علامة موجودة' },
  { field: 'unitCode', header: 'كود الوحدة', example: 'PCS', note: 'كود وحدة قياس موجودة' },
  {
    field: 'productType',
    header: 'نوع المنتج',
    example: 'منتج تام',
    note: 'منتج تام / مادة خام / نصف مصنّع / خدمة (افتراضي: منتج تام)',
  },
  { field: 'trackInventory', header: 'تتبع المخزون', type: 'boolean', example: 'نعم', note: 'نعم/لا (افتراضي: نعم)' },
  { field: 'isManufactured', header: 'مُصنّع داخلياً', type: 'boolean', example: 'لا', note: 'نعم/لا (افتراضي: لا)' },
  { field: 'costPrice', header: 'سعر التكلفة', type: 'number', example: 500 },
  { field: 'sellingPrice', header: 'سعر البيع', type: 'number', example: 750 },
  { field: 'minQuantity', header: 'الحد الأدنى', type: 'number', example: 5 },
  { field: 'reorderPoint', header: 'حد إعادة الطلب', type: 'number', example: 10 },
  { field: 'description', header: 'الوصف', example: '' },
  { field: 'isActive', header: 'نشط', type: 'boolean', example: 'نعم', note: 'نعم/لا (افتراضي: نعم)' },
];

@Injectable()
export class ProductService {
  constructor(
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(ProductImage)
    private readonly imageRepository: Repository<ProductImage>,
    @InjectRepository(ProductComponent)
    private readonly componentRepository: Repository<ProductComponent>,
    @InjectRepository(ProductStage)
    private readonly stageRepository: Repository<ProductStage>,
    @InjectRepository(ManufacturingStage)
    private readonly masterStageRepository: Repository<ManufacturingStage>,
    private readonly excel: ExcelService,
    private readonly codeSettings: CodeSettingService,
    private readonly dataSource: DataSource,
    imports: ImportRegistry,
  ) {
    imports.register('products', {
      templateFilename: 'products-template',
      template: () => this.importTemplate(),
      importRows: (file) => this.importRows(file),
    });
  }

  // =========================================================
  // EXCEL IMPORT
  // =========================================================
  importTemplate(): Promise<Buffer> {
    return this.excel.buildTemplate(IMPORT_COLUMNS, {
      sheetName: 'المنتجات',
      title: 'استيراد المنتجات',
    });
  }

  async importRows(file: UploadedExcel): Promise<ImportResult> {
    const parsed = await this.excel.parse(file, IMPORT_COLUMNS);
    const seenCode = new Set<string>();
    const seenBarcode = new Set<string>();
    return this.excel.runImport(this.dataSource, parsed, async (v, manager) => {
      const repo = manager.getRepository(Product);
      const code = await this.codeSettings.resolveCode('product', optStr(v.code), manager);
      const codeKey = code.toLowerCase();
      if (seenCode.has(codeKey)) throw new Error(`الكود «${code}» مكرر داخل الملف`);
      seenCode.add(codeKey);
      if (await repo.findOne({ where: { code }, withDeleted: true })) {
        throw new Error(`كود المنتج «${code}» مستخدم بالفعل`);
      }

      const barcode = optStr(v.barcode);
      if (barcode) {
        if (seenBarcode.has(barcode)) throw new Error(`الباركود «${barcode}» مكرر داخل الملف`);
        seenBarcode.add(barcode);
        if (await repo.findOne({ where: { barcode }, withDeleted: true })) {
          throw new Error(`الباركود «${barcode}» مستخدم بالفعل`);
        }
      }

      const categoryId = await this.resolveByCode(
        manager, ProductCategory, optStr(v.categoryCode), 'التصنيف',
      );
      const brandId = await this.resolveByCode(
        manager, Brand, optStr(v.brandCode), 'العلامة',
      );
      const unitId = await this.resolveByCode(
        manager, Unit, optStr(v.unitCode), 'الوحدة',
      );

      const productType = enumFromLabel<ProductType>(
        v.productType, PRODUCT_TYPE_LABELS, 'نوع المنتج', ProductType.FINISHED_PRODUCT,
      );
      await repo.save(
        repo.create({
          code,
          name: str(v.name, 'الاسم'),
          barcode,
          nameEn: optStr(v.nameEn),
          description: optStr(v.description),
          categoryId,
          brandId,
          unitId,
          productType,
          // A service never has stock, whatever the sheet says.
          trackInventory: productType === ProductType.SERVICE ? false : bool(v.trackInventory, true),
          isManufactured: bool(v.isManufactured, false),
          costPrice: (() => {
            const cost = optNum(v.costPrice, 0);
            const stock = productType !== ProductType.SERVICE && bool(v.trackInventory, true);
            if (stock && !(cost > 0)) throw new Error('سعر التكلفة مطلوب لمنتج المخزون (أكبر من صفر)');
            return cost;
          })(),
          sellingPrice: optNum(v.sellingPrice, 0),
          minQuantity: optNum(v.minQuantity, 0),
          reorderPoint: optNum(v.reorderPoint, 0),
          isActive: bool(v.isActive, true),
        }),
      );
    });
  }

  /** Resolve an entity id from a human `code`; null when blank, error when unknown. */
  private async resolveByCode<T extends { id: string }>(
    manager: import('typeorm').EntityManager,
    entity: new () => T,
    code: string | null,
    label: string,
  ): Promise<string | null> {
    if (!code) return null;
    const row = await manager.getRepository(entity).findOne({ where: { code } as never });
    if (!row) throw new Error(`${label} بكود «${code}» غير موجود`);
    return row.id;
  }

  // =========================================================
  // CRUD
  // =========================================================
  async create(dto: CreateProductDto): Promise<Product> {
    // Validate first: a failure after the code is generated would burn the number.
    await assertProductAccounts(this.dataSource.getRepository(ChartOfAccount), dto);
    if (dto.barcode) {
      await this.ensureUnique('barcode', dto.barcode, undefined, 'الباركود مستخدم بالفعل');
    }
    const code = await this.codeSettings.resolveCode('product', dto.code);
    await this.ensureUnique('code', code, undefined, 'كود المنتج مستخدم بالفعل');
    const { components, stages, ...rest } = dto;
    const estimated = rest.isManufactured ? await this.estimatedCost(components ?? [], stages ?? []) : null;
    if (estimated !== null) rest.costPrice = estimated;
    this.assertStockCost({ ...rest, ...this.inventoryFlag(rest) });
    const saved = await this.productRepository.save(this.productRepository.create({ ...rest, ...this.inventoryFlag(rest), code }));
    if (components?.length) await this.replaceComponents(saved.id, components);
    if (stages?.length) await this.replaceStages(saved.id, stages);
    return this.findOne(saved.id);
  }

  /**
   * A manufactured product with a BOM / a stage route carries an ESTIMATED cost:
   * components at their unit cost + the stages' unit wages — the user doesn't key
   * it in (it varies with workers, stages and materials; each order computes its
   * actual cost). Null when there is nothing to estimate from, or it comes to 0
   * (then the cost price typed in applies).
   */
  private async estimatedCost(
    components: { componentProductId: string; quantity: number }[],
    stages: { unitWage?: number | null }[],
  ): Promise<number | null> {
    if (!components.length && !stages.length) return null;
    const { total } = await estimateManufacturedCost(this.dataSource.manager, components, stages);
    return total > 0 ? total : null;
  }

  /**
   * A stock product must carry a cost: it is the last fallback of the cost of
   * sales (after the warehouse averages), so a stock product is never sold at 0.
   */
  private assertStockCost(p: { productType?: ProductType; trackInventory?: boolean; costPrice?: number | null; name?: string }): void {
    const stock = p.productType !== ProductType.SERVICE && p.trackInventory !== false;
    if (stock && !(Number(p.costPrice) > 0)) {
      throw new BadRequestException(`سعر التكلفة مطلوب لمنتج المخزون${p.name ? ` «${p.name}»` : ''} — لازم يكون أكبر من صفر`);
    }
  }

  /** A service has no stock: never let it be flagged as inventory-tracked. */
  private inventoryFlag(p: { productType?: ProductType; trackInventory?: boolean }): { trackInventory?: boolean } {
    return p.productType === ProductType.SERVICE ? { trackInventory: false } : {};
  }

  /** Replace a product's Bill of Materials with the given component lines. */
  private async replaceComponents(
    productId: string,
    components: { componentProductId: string; quantity: number }[],
  ): Promise<void> {
    await this.componentRepository.delete({ parentProductId: productId });
    if (!components.length) return;
    await this.componentRepository.save(
      components.map((c) =>
        this.componentRepository.create({
          parentProductId: productId,
          componentProductId: c.componentProductId,
          quantity: c.quantity,
        }),
      ),
    );
  }

  /** Replace a product's production route (stages in the given order). */
  private async replaceStages(productId: string, stages: { stageId: string; expectedDays?: number | null; unitWage?: number | null }[]): Promise<void> {
    const ids = [...new Set(stages.map((s) => s.stageId))];
    if (ids.length !== stages.length) throw new BadRequestException('المرحلة مكررة في مسار التصنيع');
    if (ids.length) {
      const found = await this.masterStageRepository.find({ where: { id: In(ids) } });
      if (found.length !== ids.length) throw new BadRequestException('إحدى مراحل التصنيع غير موجودة');
    }
    await this.stageRepository.delete({ productId });
    if (!stages.length) return;
    await this.stageRepository.save(
      stages.map((s, i) =>
        this.stageRepository.create({ productId, stageId: s.stageId, sequence: i + 1, expectedDays: s.expectedDays ?? null, unitWage: s.unitWage ?? null }),
      ),
    );
  }

  async findAll(query: QueryProductDto): Promise<PaginatedResult<Product>> {
    const qb = this.productRepository
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.category', 'category')
      .leftJoinAndSelect('product.brand', 'brand')
      .leftJoinAndSelect('product.unit', 'unit')
      .leftJoinAndSelect('product.images', 'images');

    const categoryIds = await categorySubtreeIds(this.productRepository.manager, query.categoryId);
    this.applyListFilters(qb, query, categoryIds);

    const sortBy = SORTABLE.includes(query.sortBy ?? '') ? query.sortBy! : 'createdAt';
    qb.orderBy(`product.${sortBy}`, query.order);
    qb.addOrderBy('images.displayOrder', 'ASC');
    qb.skip(query.skip).take(query.perPage);

    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query.page, query.perPage);
  }

  /** The list's filters (alias `product`), shared by the page query and the summary cards. */
  private applyListFilters(qb: SelectQueryBuilder<Product>, query: QueryProductDto, categoryIds: string[] | null): void {
    if (query.search) {
      qb.andWhere(
        '(product.code LIKE :s OR product.name LIKE :s OR product.nameEn LIKE :s OR product.barcode LIKE :s)',
        { s: `%${query.search}%` },
      );
    }
    // A parent category covers the products of all its subcategories.
    if (categoryIds) {
      qb.andWhere('product.categoryId IN (:...categoryIds)', { categoryIds });
    }
    if (query.brandId) {
      qb.andWhere('product.brandId = :brandId', { brandId: query.brandId });
    }
    if (query.productType) {
      qb.andWhere('product.productType = :productType', { productType: query.productType });
    }
    if (query.isActive !== undefined) {
      qb.andWhere('product.isActive = :isActive', { isActive: query.isActive });
    }
  }

  /**
   * Analysis cards for the products list, over EXACTLY the list's filters.
   * Stock value = Σ quantity × avgCost from warehouse stock of the filtered
   * products, limited to the caller's branch scope (warehouses of their branches).
   */
  async summary(query: QueryProductDto, branchScope: BranchScope = null) {
    const categoryIds = await categorySubtreeIds(this.productRepository.manager, query.categoryId);
    const qb = this.productRepository.createQueryBuilder('product');
    this.applyListFilters(qb, query, categoryIds);
    const raw = await qb
      .select('COUNT(*)', 'cnt')
      .addSelect('SUM(CASE WHEN product.isActive = 1 THEN 1 ELSE 0 END)', 'active')
      .addSelect(`SUM(CASE WHEN product.productType = 'finished_product' THEN 1 ELSE 0 END)`, 'finished')
      .addSelect(`SUM(CASE WHEN product.productType = 'raw_material' THEN 1 ELSE 0 END)`, 'raw')
      .addSelect(`SUM(CASE WHEN product.productType = 'semi_finished' THEN 1 ELSE 0 END)`, 'semi')
      .addSelect(`SUM(CASE WHEN product.productType = 'service' THEN 1 ELSE 0 END)`, 'service')
      .addSelect('SUM(CASE WHEN product.trackInventory = 1 THEN 1 ELSE 0 END)', 'tracked')
      .addSelect('SUM(CASE WHEN product.isManufactured = 1 THEN 1 ELSE 0 END)', 'manufactured')
      .getRawOne<Record<string, string | null>>();

    const stockQb = this.productRepository
      .createQueryBuilder('product')
      .innerJoin(WarehouseStock, 'ws', 'ws.productId = product.id AND ws.deletedAt IS NULL')
      .innerJoin(Warehouse, 'w', 'w.id = ws.warehouseId AND w.deletedAt IS NULL');
    this.applyListFilters(stockQb, query, categoryIds);
    applyBranchScope(stockQb, 'w.branchId', branchScope);
    const stock = await stockQb
      .select('COALESCE(SUM(ws.quantity * ws.avgCost), 0)', 'value')
      .addSelect('COALESCE(SUM(ws.quantity), 0)', 'qty')
      .addSelect('COUNT(DISTINCT CASE WHEN ws.quantity > 0 THEN product.id END)', 'inStock')
      .getRawOne<Record<string, string | null>>();

    const n = (r: Record<string, string | null> | undefined, k: string) => Number(r?.[k] ?? 0) || 0;
    const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
    return {
      count: n(raw, 'cnt'),
      activeCount: n(raw, 'active'),
      finishedCount: n(raw, 'finished'),
      rawMaterialCount: n(raw, 'raw'),
      semiFinishedCount: n(raw, 'semi'),
      serviceCount: n(raw, 'service'),
      trackedCount: n(raw, 'tracked'),
      manufacturedCount: n(raw, 'manufactured'),
      inStockCount: n(stock, 'inStock'),
      stockQuantity: Math.round(n(stock, 'qty') * 1000) / 1000,
      stockValue: r2(n(stock, 'value')),
    };
  }

  async findOne(id: string): Promise<Product> {
    const product = await this.productRepository.findOne({
      where: { id },
      relations: { category: true, brand: true, unit: true, images: true, components: true, stages: true },
      order: { images: { displayOrder: 'ASC' }, stages: { sequence: 'ASC' } },
    });
    if (!product) {
      throw new NotFoundException('لم يتم العثور على المنتج');
    }
    // Route stages carry their name for the editor.
    if (product.stages?.length) {
      const masters = await this.masterStageRepository.find({ where: { id: In(product.stages.map((s) => s.stageId)) }, withDeleted: true });
      const name = new Map(masters.map((s): [string, string] => [s.id, s.name]));
      (product.stages as Array<ProductStage & { stageName?: string | null }>).forEach((s) => (s.stageName = name.get(s.stageId) ?? null));
    }
    return product;
  }

  async update(id: string, dto: UpdateProductDto): Promise<Product> {
    // Load WITHOUT relations: a stale loaded `category`/`brand`/`unit` object
    // would override the changed FK (categoryId/brandId/unitId) on save.
    const product = await this.productRepository.findOne({ where: { id } });
    if (!product) throw new NotFoundException('لم يتم العثور على المنتج');
    if (dto.code && dto.code !== product.code) {
      await this.ensureUnique('code', dto.code, id, 'كود المنتج مستخدم بالفعل');
    }
    if (dto.barcode && dto.barcode !== product.barcode) {
      await this.ensureUnique('barcode', dto.barcode, id, 'الباركود مستخدم بالفعل');
    }
    await assertProductAccounts(this.dataSource.getRepository(ChartOfAccount), dto, product);
    const { components, stages, ...rest } = dto;
    Object.assign(product, rest, this.inventoryFlag({ ...product, ...rest }));
    if (product.isManufactured) {
      // The lines being saved, else the ones already on the product.
      const bom = components ?? (await this.componentRepository.find({ where: { parentProductId: id } }));
      const route = stages ?? (await this.stageRepository.find({ where: { productId: id } }));
      const estimated = await this.estimatedCost(bom.map((c) => ({ componentProductId: c.componentProductId, quantity: Number(c.quantity) })), route);
      if (estimated !== null) product.costPrice = estimated;
    }
    this.assertStockCost(product);
    await this.productRepository.save(product);
    // Replace the BOM / the stage route only when the caller sent them.
    if (components !== undefined) await this.replaceComponents(id, components);
    if (stages !== undefined) await this.replaceStages(id, stages);
    return this.findOne(id);
  }

  /**
   * Delete only when nothing live references it (stock, movements, documents,
   * BOMs, opening balances); otherwise refuse with where it's used. Read-only
   * check — existing and already-deleted data are never changed.
   */
  async remove(id: string): Promise<void> {
    const product = await this.findOne(id);
    await assertNotReferenced(this.dataSource, id, PRODUCT_REFERENCES, `المنتج «${product.name}»`);
    await this.productRepository.softDelete(id);
  }

  async restore(id: string): Promise<void> {
    await this.productRepository.restore(id);
  }

  // =========================================================
  // IMAGES
  // =========================================================
  async addImages(productId: string, files: UploadedImage[]): Promise<ProductImage[]> {
    await this.findOne(productId);
    if (!files?.length) {
      throw new BadRequestException('لم يتم إرفاق أي صور');
    }
    for (const file of files) {
      if (!ALLOWED_MIME.includes(file.mimetype)) {
        throw new BadRequestException('صيغة الصورة غير مدعومة (JPG / PNG / WEBP فقط)');
      }
    }

    await fs.mkdir(UPLOAD_DIR, { recursive: true });

    const existing = await this.imageRepository.find({ where: { productId } });
    let order = existing.reduce((max, img) => Math.max(max, img.displayOrder), -1);
    let hasPrimary = existing.some((img) => img.isPrimary);

    const saved: ProductImage[] = [];
    for (const file of files) {
      const ext = extname(file.originalname) || this.extFromMime(file.mimetype);
      const fileName = `${randomUUID()}${ext}`;
      await fs.writeFile(join(UPLOAD_DIR, fileName), file.buffer);

      order += 1;
      const image = await this.imageRepository.save(
        this.imageRepository.create({
          productId,
          fileName,
          originalName: file.originalname,
          fileSize: file.size,
          mimeType: file.mimetype,
          url: `${PUBLIC_PREFIX}/${fileName}`,
          displayOrder: order,
          isPrimary: !hasPrimary, // first ever image becomes primary
        }),
      );
      hasPrimary = true;
      saved.push(image);
    }

    return this.imagesOf(productId);
  }

  async deleteImage(productId: string, imageId: string): Promise<ProductImage[]> {
    const image = await this.imageRepository.findOne({
      where: { id: imageId, productId },
    });
    if (!image) {
      throw new NotFoundException('لم يتم العثور على الصورة');
    }

    await this.imageRepository.delete(image.id);
    await this.unlinkQuietly(image.fileName);

    // Promote a new primary if we removed the primary one.
    if (image.isPrimary) {
      const next = await this.imageRepository.findOne({
        where: { productId },
        order: { displayOrder: 'ASC' },
      });
      if (next) {
        next.isPrimary = true;
        await this.imageRepository.save(next);
      }
    }

    return this.imagesOf(productId);
  }

  async setPrimary(productId: string, imageId: string): Promise<ProductImage[]> {
    const image = await this.imageRepository.findOne({
      where: { id: imageId, productId },
    });
    if (!image) {
      throw new NotFoundException('لم يتم العثور على الصورة');
    }
    await this.imageRepository.update({ productId }, { isPrimary: false });
    await this.imageRepository.update(image.id, { isPrimary: true });
    return this.imagesOf(productId);
  }

  async reorderImages(productId: string, imageIds: string[]): Promise<ProductImage[]> {
    const images = await this.imageRepository.find({ where: { productId } });
    const ownedIds = new Set(images.map((i) => i.id));
    if (imageIds.length !== images.length || imageIds.some((id) => !ownedIds.has(id))) {
      throw new BadRequestException('قائمة الصور لا تطابق صور المنتج');
    }
    await Promise.all(
      imageIds.map((id, index) =>
        this.imageRepository.update(id, { displayOrder: index }),
      ),
    );
    return this.imagesOf(productId);
  }

  // =========================================================
  // PRIVATE
  // =========================================================
  private imagesOf(productId: string): Promise<ProductImage[]> {
    return this.imageRepository.find({
      where: { productId },
      order: { displayOrder: 'ASC' },
    });
  }

  private async ensureUnique(
    field: 'code' | 'barcode',
    value: string,
    ignoreId?: string,
    message = 'القيمة مستخدمة بالفعل',
  ): Promise<void> {
    const existing = await this.productRepository.findOne({
      where: { [field]: value } as never,
    });
    if (existing && existing.id !== ignoreId) {
      throw new ConflictException(message);
    }
  }

  private extFromMime(mime: string): string {
    if (mime === 'image/png') return '.png';
    if (mime === 'image/webp') return '.webp';
    return '.jpg';
  }

  private async unlinkQuietly(fileName: string): Promise<void> {
    try {
      await fs.unlink(join(UPLOAD_DIR, fileName));
    } catch {
      // File already gone — ignore.
    }
  }
}
